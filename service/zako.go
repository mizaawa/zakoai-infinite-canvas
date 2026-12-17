package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/tigerowo/infinite-canvas/model"
)

const ZakoEmailHeader = "X-Sub2API-User-Email"

// Only send the documented audio-to-video fields. Never forward local media paths.
func ZakoVideoBody(body []byte) ([]byte, error) {
	var input struct {
		Model      string   `json:"model"`
		Prompt     string   `json:"prompt"`
		AudioURLs  []string `json:"reference_audio_urls"`
		Duration   int      `json:"duration,omitempty"`
		Resolution string   `json:"resolution,omitempty"`
		Ratio      string   `json:"ratio,omitempty"`
	}
	if json.Unmarshal(body, &input) != nil || strings.TrimSpace(input.Model) == "" || strings.TrimSpace(input.Prompt) == "" || input.Duration < 0 {
		return nil, errors.New("请检查视频模型、提示词和时长")
	}
	if len(input.AudioURLs) == 0 {
		return nil, errors.New("生成视频至少需要一个参考音频链接")
	}
	for _, raw := range input.AudioURLs {
		u, err := url.Parse(raw)
		if err != nil || u.Hostname() == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
			return nil, errors.New("请提供可直接访问的 HTTP 或 HTTPS 音频链接")
		}
	}
	return json.Marshal(input)
}

type zakoImageTask struct {
	ID     string          `json:"id"`
	TaskID string          `json:"task_id"`
	Status string          `json:"status"`
	Result json.RawMessage `json:"result"`
	Error  struct {
		Message string `json:"message"`
	} `json:"error"`
}

// The account proxy keeps its existing task ID. Only GETs may be retried after creation.
func AwaitZakoImage(ctx context.Context, channel model.ModelChannel, response *http.Response) ([]byte, error) {
	var created zakoImageTask
	if err := json.NewDecoder(response.Body).Decode(&created); err != nil {
		return nil, errors.New("无法解析异步生图任务")
	}
	id := firstVideoTaskValue(created.TaskID, created.ID)
	if id == "" {
		return nil, errors.New("异步生图未返回任务 ID")
	}
	ctx, cancel := context.WithTimeout(ctx, 31*time.Minute)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, BuildModelChannelURL(channel, "/images/tasks/"+url.PathEscape(id)), nil)
	if err != nil {
		return nil, err
	}
	SetModelChannelAuthHeader(request, channel)
	request.Header.Set(ZakoEmailHeader, channel.ImageTaskEmail)
	response.Body.Close()
	client := HTTPClientForChannel(channel)
	client.Timeout = min(client.Timeout, 30*time.Second)
	retry := response.Header.Get("Retry-After")
	for {
		seconds, _ := strconv.Atoi(retry)
		select {
		case <-ctx.Done():
			return nil, fmt.Errorf("图片任务 %s 查询已停止：%w", id, ctx.Err())
		case <-time.After(time.Duration(max(3, seconds)) * time.Second):
		}
		res, err := client.Do(request)
		if err != nil {
			continue
		}
		retry = res.Header.Get("Retry-After")
		var task zakoImageTask
		err = json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(&task)
		res.Body.Close()
		if res.StatusCode == http.StatusTooManyRequests || res.StatusCode >= 500 {
			continue
		}
		if task.Error.Message != "" {
			return nil, errors.New(task.Error.Message)
		}
		if err != nil || res.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("图片任务 %s 查询失败：HTTP %d", id, res.StatusCode)
		}
		switch task.Status {
		case "queued", "processing":
			continue
		case "completed":
			var result struct {
				Data []json.RawMessage `json:"data"`
			}
			if json.Unmarshal(task.Result, &result) != nil || len(result.Data) == 0 {
				return nil, errors.New("异步生图完成但未返回图片")
			}
			return task.Result, nil
		case "failed":
			return nil, fmt.Errorf("图片任务 %s 生成失败", id)
		default:
			return nil, fmt.Errorf("图片任务 %s 状态异常：%s", id, task.Status)
		}
	}
}
