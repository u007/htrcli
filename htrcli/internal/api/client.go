package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// Client is an HTTP client for the HTR NControl server.
type Client struct {
	BaseURL    string
	Token      string
	HTTPClient *http.Client
	// TabBrowser pins tab-routed requests (ExecuteCommand, ExecuteCommandInto,
	// GetTab) to tabs of that browser ("chrome" or "firefox"). Empty accepts any
	// browser. Tab-less requests never carry it, because the daemon rejects a
	// browser on them.
	TabBrowser string
}

// NewClient creates a new API client.
func NewClient(baseURL, token string) *Client {
	return &Client{
		BaseURL: baseURL,
		Token:   token,
		HTTPClient: &http.Client{
			Timeout: 30 * time.Second,
		},
	}
}

// doRequestClient executes an HTTP request with the given client and returns the response body.
func (c *Client) doRequestClient(client *http.Client, method, path string, body any) ([]byte, error) {
	url := c.BaseURL + path

	var bodyReader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return nil, fmt.Errorf("failed to marshal request body: %w", err)
		}
		bodyReader = bytes.NewReader(data)
	}

	req, err := http.NewRequest(method, url, bodyReader)
	if err != nil {
		return nil, &ConnectionError{Message: fmt.Sprintf("failed to create request: %v", err)}
	}

	req.Header.Set("Content-Type", "application/json")
	if c.Token != "" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	}

	resp, err := client.Do(req)
	if err != nil {
		return nil, &ConnectionError{Message: fmt.Sprintf("failed to connect to server: %v", err)}
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("failed to read response: %w", err)
	}

	if resp.StatusCode == 403 {
		return nil, &AuthError{Message: "authentication failed: invalid or missing token"}
	}

	if resp.StatusCode == 404 {
		var apiResp ApiResponse
		if json.Unmarshal(data, &apiResp) == nil && apiResp.Error != "" {
			return nil, &NotFoundError{Message: apiResp.Error}
		}
		return nil, &NotFoundError{Message: "resource not found"}
	}

	if resp.StatusCode >= 400 {
		return nil, &APIError{StatusCode: resp.StatusCode, Message: string(data)}
	}

	return data, nil
}

// doRequest executes an HTTP request using the default client and returns the response body.
func (c *Client) doRequest(method, path string, body any) ([]byte, error) {
	return c.doRequestClient(c.HTTPClient, method, path, body)
}

// doRequestWithEnvelope executes a request and unpacks the ApiResponse envelope.
func (c *Client) doRequestWithEnvelope(method, path string, body any) (any, error) {
	data, err := c.doRequest(method, path, body)
	if err != nil {
		return nil, err
	}

	var apiResp ApiResponse
	if err := json.Unmarshal(data, &apiResp); err != nil {
		return nil, fmt.Errorf("failed to parse response: %w", err)
	}

	if !apiResp.OK {
		return nil, &APIError{Message: apiResp.Error}
	}

	return apiResp.Data, nil
}

// PostEvents forwards captured events to the daemon.
func (c *Client) PostEvents(tabID int, kind string, entries []EventEntry) error {
	_, err := c.doRequestWithEnvelope("POST", "/api/events/ingest", IngestEventsRequest{
		TabID:   tabID,
		Kind:    kind,
		Entries: entries,
	})
	return err
}

// GetEvents polls captured events since a cursor.
func (c *Client) GetEvents(tabID *int, kind string, since int) (*EventsResponse, error) {
	path := fmt.Sprintf("/api/events?kind=%s&since=%d", kind, since)
	if tabID != nil {
		path += "&tab=" + strconv.Itoa(*tabID)
	}

	data, err := c.doRequest("GET", path, nil)
	if err != nil {
		return nil, err
	}

	var apiResp ApiResponse
	if err := json.Unmarshal(data, &apiResp); err != nil {
		return nil, fmt.Errorf("failed to parse response: %w", err)
	}
	if !apiResp.OK {
		return nil, &APIError{Message: apiResp.Error}
	}

	dataBytes, err := json.Marshal(apiResp.Data)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal data: %w", err)
	}

	var events EventsResponse
	if err := json.Unmarshal(dataBytes, &events); err != nil {
		return nil, fmt.Errorf("failed to parse events response: %w", err)
	}

	return &events, nil
}

// GetHealth checks server health.
func (c *Client) GetHealth() (*HealthResponse, error) {
	data, err := c.doRequest("GET", "/api/health", nil)
	if err != nil {
		return nil, err
	}

	var apiResp ApiResponse
	if err := json.Unmarshal(data, &apiResp); err != nil {
		return nil, fmt.Errorf("failed to parse response: %w", err)
	}

	if !apiResp.OK {
		return nil, &APIError{Message: apiResp.Error}
	}

	dataBytes, err := json.Marshal(apiResp.Data)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal data: %w", err)
	}

	var health HealthResponse
	if err := json.Unmarshal(dataBytes, &health); err != nil {
		return nil, fmt.Errorf("failed to parse health response: %w", err)
	}

	return &health, nil
}

// ListTabs returns all connected browser tabs.
func (c *Client) ListTabs() ([]TabInfo, error) {
	data, err := c.doRequest("GET", "/api/tabs", nil)
	if err != nil {
		return nil, err
	}

	var apiResp ApiResponse
	if err := json.Unmarshal(data, &apiResp); err != nil {
		return nil, fmt.Errorf("failed to parse response: %w", err)
	}

	if !apiResp.OK {
		return nil, &APIError{Message: apiResp.Error}
	}

	dataBytes, err := json.Marshal(apiResp.Data)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal data: %w", err)
	}

	var tabs []TabInfo
	if err := json.Unmarshal(dataBytes, &tabs); err != nil {
		return nil, fmt.Errorf("failed to parse tabs: %w", err)
	}

	return tabs, nil
}

// GetTab returns information about a specific tab.
func (c *Client) GetTab(id int) (*TabInfo, error) {
	path := "/api/tabs/" + strconv.Itoa(id)
	if c.TabBrowser != "" {
		path += "?browser=" + url.QueryEscape(c.TabBrowser)
	}
	data, err := c.doRequest("GET", path, nil)
	if err != nil {
		return nil, err
	}

	var apiResp ApiResponse
	if err := json.Unmarshal(data, &apiResp); err != nil {
		return nil, fmt.Errorf("failed to parse response: %w", err)
	}

	if !apiResp.OK {
		return nil, &APIError{Message: apiResp.Error}
	}

	dataBytes, err := json.Marshal(apiResp.Data)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal data: %w", err)
	}

	var tab TabInfo
	if err := json.Unmarshal(dataBytes, &tab); err != nil {
		return nil, fmt.Errorf("failed to parse tab: %w", err)
	}

	return &tab, nil
}

// ExecuteCommand sends a command to a specific tab, pinned to c.TabBrowser, or to
// the default tab when tabID is nil.
func (c *Client) ExecuteCommand(tabID *int, cmd Command) (*CommandResult, error) {
	path := "/api/command"
	req := CommandRequest{Command: cmd}
	if tabID != nil {
		path = "/api/tabs/" + strconv.Itoa(*tabID) + "/command"
		req.Browser = c.TabBrowser
	}
	return c.postCommand(path, req)
}

// ExecuteTabCommand sends a command to tabID, accepting only a tab that belongs
// to browser ("chrome" or "firefox"; "" accepts any browser).
func (c *Client) ExecuteTabCommand(tabID int, browser string, cmd Command) (*CommandResult, error) {
	return c.postCommand("/api/tabs/"+strconv.Itoa(tabID)+"/command", CommandRequest{Command: cmd, Browser: browser})
}

// commandHTTPClient bounds a command POST just past the daemon's 30 s command
// timeout, so the daemon's own timeout error reaches the caller first. A shorter
// client gives up early and leaves the daemon still waiting on the relay.
var commandHTTPClient = &http.Client{Timeout: 35 * time.Second}

// postCommand POSTs req to path and decodes the command result.
func (c *Client) postCommand(path string, req CommandRequest) (*CommandResult, error) {
	data, err := c.doRequestClient(commandHTTPClient, "POST", path, req)
	if err != nil {
		return nil, err
	}

	var apiResp ApiResponse
	if err := json.Unmarshal(data, &apiResp); err != nil {
		return nil, fmt.Errorf("failed to parse response: %w", err)
	}

	if !apiResp.OK {
		return nil, &APIError{Message: apiResp.Error}
	}

	dataBytes, err := json.Marshal(apiResp.Data)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal data: %w", err)
	}

	var result CommandResult
	if err := json.Unmarshal(dataBytes, &result); err != nil {
		return nil, fmt.Errorf("failed to parse command result: %w", err)
	}

	return &result, nil
}

// commandDataEnvelope mirrors the ApiResponse envelope, but keeps the
// command result's `data` as a json.RawMessage.
//
// That is the whole point: json.RawMessage is a subslice of the response
// bytes, so nothing is copied or re-encoded on the way to the caller's type.
type commandDataEnvelope struct {
	OK    bool   `json:"ok"`
	Error string `json:"error"`
	Data  struct {
		ID      string          `json:"id"`
		Success bool            `json:"success"`
		Error   string          `json:"error"`
		Data    json.RawMessage `json:"data"`
	} `json:"data"`
}

// ExecuteBackgroundCommandInto runs a command in the extension's background
// service worker with no tab involved, decoding the result's `data` directly
// into out. It is the tab-less counterpart of ExecuteCommandInto and shares its
// single-pass decode through commandDataEnvelope, so a large payload (a
// recording with screenshots) is copied once rather than marshalled back to
// bytes and re-parsed.
//
// browserHint is advisory: the daemon prefers a relay that announced it and
// falls back to the earliest-connected relay when none matches, so this is never
// a hard selector. Pass "" for no preference.
func (c *Client) ExecuteBackgroundCommandInto(cmd Command, browserHint string, out any) error {
	return c.postBackgroundInto(BackgroundCommandRequest{Command: cmd, Browser: browserHint}, out)
}

// ExecuteBrowserCommandInto runs a tab-less command in the background worker of
// browser alone. Unlike ExecuteBackgroundCommandInto it never falls back to
// another browser, and it fails when browser has no connected relay. Use it when
// the answering browser decides the outcome, such as closing a tab by its ID.
func (c *Client) ExecuteBrowserCommandInto(browser string, cmd Command, out any) error {
	return c.postBackgroundInto(BackgroundCommandRequest{Command: cmd, Browser: browser, BrowserStrict: true}, out)
}

// postBackgroundInto POSTs req to the background route and decodes the result's
// `data` into out. Both background variants share it.
func (c *Client) postBackgroundInto(req BackgroundCommandRequest, out any) error {
	cmd := req.Command
	data, err := c.doRequestClient(commandHTTPClient, "POST", "/api/background/command", req)
	if err != nil {
		return err
	}

	var env commandDataEnvelope
	if err := json.Unmarshal(data, &env); err != nil {
		return fmt.Errorf("failed to parse response: %w", err)
	}
	if !env.OK {
		return &APIError{Message: env.Error}
	}
	if !env.Data.Success {
		if env.Data.Error == "" {
			// A failed command with no message would otherwise surface as an
			// empty error string, which reads like success at the call site.
			return fmt.Errorf("command %q failed without an error message", cmd.Action)
		}
		return fmt.Errorf("%s", env.Data.Error)
	}

	if out == nil || len(env.Data.Data) == 0 {
		return nil
	}
	if err := json.Unmarshal(env.Data.Data, out); err != nil {
		return fmt.Errorf("failed to decode command result: %w", err)
	}
	return nil
}

func (c *Client) ExecuteCommandInto(tabID *int, cmd Command, out any) error {
	req := CommandRequest{Command: cmd}

	path := "/api/command"
	if tabID != nil {
		path = "/api/tabs/" + strconv.Itoa(*tabID) + "/command"
		req.Browser = c.TabBrowser
	}

	data, err := c.doRequest("POST", path, req)
	if err != nil {
		return err
	}

	var env commandDataEnvelope
	if err := json.Unmarshal(data, &env); err != nil {
		return fmt.Errorf("failed to parse response: %w", err)
	}
	if !env.OK {
		return &APIError{Message: env.Error}
	}
	if !env.Data.Success {
		if env.Data.Error == "" {
			// A failed command with no message would otherwise surface as an
			// empty error string, which reads like success at the call site.
			return fmt.Errorf("command %q failed without an error message", cmd.Action)
		}
		return fmt.Errorf("%s", env.Data.Error)
	}

	if out == nil || len(env.Data.Data) == 0 {
		return nil
	}
	if err := json.Unmarshal(env.Data.Data, out); err != nil {
		return fmt.Errorf("failed to decode command result: %w", err)
	}
	return nil
}

// GetPageInfo returns information about the current page. A non-nil tabID
// targets that tab (the --tab flag); nil falls back to the server's default.
func (c *Client) GetPageInfo(tabID *int) (*PageInfo, error) {
	path := "/api/page"
	if tabID != nil {
		path += "?tab=" + strconv.Itoa(*tabID)
	}
	data, err := c.doRequest("GET", path, nil)
	if err != nil {
		return nil, err
	}

	var apiResp ApiResponse
	if err := json.Unmarshal(data, &apiResp); err != nil {
		return nil, fmt.Errorf("failed to parse response: %w", err)
	}

	if !apiResp.OK {
		return nil, &APIError{Message: apiResp.Error}
	}

	dataBytes, err := json.Marshal(apiResp.Data)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal data: %w", err)
	}

	var page PageInfo
	if err := json.Unmarshal(dataBytes, &page); err != nil {
		return nil, fmt.Errorf("failed to parse page info: %w", err)
	}

	return &page, nil
}

// GetScreenshot captures a viewport screenshot and returns the base64 PNG data.
func (c *Client) GetScreenshot() (string, error) {
	return c.GetScreenshotOpts(ScreenshotOptions{})
}

// GetScreenshotOpts captures a screenshot with the given options and returns the
// base64 PNG data. When FullPage is true, the HTTP timeout is extended to 90s.
func (c *Client) GetScreenshotOpts(opts ScreenshotOptions) (string, error) {
	q := url.Values{}
	if opts.FullPage {
		q.Set("fullPage", "true")
	}
	if len(opts.Annotate) > 0 {
		raw, err := json.Marshal(opts.Annotate)
		if err != nil {
			return "", fmt.Errorf("failed to marshal annotate selectors: %w", err)
		}
		q.Set("annotate", string(raw))
	}
	if opts.TabID != nil {
		q.Set("tab", strconv.Itoa(*opts.TabID))
	}

	path := "/api/screenshot"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}

	client := c.HTTPClient
	if opts.FullPage {
		client = &http.Client{Timeout: 90 * time.Second}
	}

	data, err := c.doRequestClient(client, "GET", path, nil)
	if err != nil {
		return "", err
	}

	var apiResp ApiResponse
	if err := json.Unmarshal(data, &apiResp); err != nil {
		return "", fmt.Errorf("failed to parse response: %w", err)
	}

	if !apiResp.OK {
		return "", &APIError{Message: apiResp.Error}
	}

	// The screenshot data is in apiResp.Data as a string (base64)
	if apiResp.Data == nil {
		return "", fmt.Errorf("no screenshot data received")
	}

	// Marshal and unmarshal to get the string value
	dataBytes, err := json.Marshal(apiResp.Data)
	if err != nil {
		return "", fmt.Errorf("failed to marshal data: %w", err)
	}

	var screenshot string
	if err := json.Unmarshal(dataBytes, &screenshot); err != nil {
		return "", fmt.Errorf("failed to parse screenshot: %w", err)
	}

	return screenshot, nil
}
