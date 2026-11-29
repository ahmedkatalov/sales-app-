package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"net/url"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
)

const (
	aiVPNSubscriptionLimit = 512 * 1024
	aiVPNResponseLimit     = 16 * 1024 * 1024
)

type aiVPNError struct{ message string }

func (err *aiVPNError) Error() string { return err.message }

func newAIVPNError(message string) *aiVPNError { return &aiVPNError{message: message} }

var (
	errAIVPNFormat     = newAIVPNError("Проверьте ссылку VPN. Поддерживаются VLESS, HTTP(S), SOCKS5 и HTTPS-подписки.")
	errAIVPNPublicIP   = newAIVPNError("Сервер VPN должен иметь публичный IP-адрес.")
	errAIVPNConnect    = newAIVPNError("Не удалось подключиться к провайдеру ИИ через VPN. Проверьте ключ и доступность сервера.")
	errAIVPNLargeReply = newAIVPNError("Слишком большой ответ провайдера ИИ.")
	errAIVPNVLESS      = newAIVPNError("Проверьте ссылку VLESS. Поддерживаются TCP, WebSocket, gRPC и XHTTP.")
	aiVPNUUID          = regexp.MustCompile(`(?i)^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$`)
	aiVPNHostname      = regexp.MustCompile(`(?i)^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$`)
	aiVPNXraySlots     = make(chan struct{}, 16)
)

type aiVPNRoute struct {
	url          *url.URL
	subscription bool
	vless        map[string]any
}

func validateAIVPNKey(key string) error {
	_, err := parseAIVPNKey(key)
	return err
}

func parseAIVPNKey(key string) (aiVPNRoute, error) {
	key = strings.TrimSpace(key)
	if key == "" || len(key) > 16384 || strings.IndexFunc(key, unicode.IsControl) >= 0 {
		return aiVPNRoute{}, errAIVPNFormat
	}
	u, err := url.Parse(key)
	if err != nil || u.Opaque != "" || !validAIVPNHost(u.Hostname()) {
		return aiVPNRoute{}, errAIVPNFormat
	}
	if ip, err := netip.ParseAddr(u.Hostname()); err == nil && !isPublicAIVPNIP(ip) {
		return aiVPNRoute{}, errAIVPNPublicIP
	}
	if u.Port() != "" {
		port, err := strconv.ParseUint(u.Port(), 10, 16)
		if err != nil || port == 0 {
			return aiVPNRoute{}, errAIVPNFormat
		}
	}
	route := aiVPNRoute{url: u}
	switch u.Scheme {
	case "vless":
		route.vless, err = aiVPNVLESSSettings(u)
		return route, err
	case "https":
		if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.ForceQuery {
			if u.User != nil || u.Fragment != "" {
				return aiVPNRoute{}, newAIVPNError("Для VPN-подписки нужна HTTPS-ссылка без логина, пароля и фрагмента.")
			}
			route.subscription = true
			return route, nil
		}
	case "http", "socks5", "socks5h":
	default:
		return aiVPNRoute{}, errAIVPNFormat
	}
	if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return aiVPNRoute{}, errAIVPNFormat
	}
	if u.User != nil {
		password, _ := u.User.Password()
		if u.User.Username() == "" || len(u.User.Username()) > 255 || len(password) > 255 ||
			strings.IndexFunc(u.User.Username()+password, unicode.IsControl) >= 0 {
			return aiVPNRoute{}, errAIVPNFormat
		}
	}
	return route, nil
}

func validAIVPNHost(host string) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.Zone() == ""
	}
	absolute := strings.ToLower(strings.TrimSuffix(host, "."))
	if absolute == "localhost" || strings.HasSuffix(absolute, ".localhost") {
		return false
	}
	return len(host) <= 253 && aiVPNHostname.MatchString(host)
}

var aiVPNReserved = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"), netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
}

var aiVPNGlobalIPv6 = netip.MustParsePrefix("2000::/3")

func isPublicAIVPNIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" || (ip.Is6() && !aiVPNGlobalIPv6.Contains(ip)) {
		return false
	}
	for _, prefix := range aiVPNReserved {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

func resolveAIVPNIP(ctx context.Context, host string) (string, error) {
	if ip, err := netip.ParseAddr(host); err == nil {
		if !isPublicAIVPNIP(ip) {
			return "", errAIVPNPublicIP
		}
		return ip.Unmap().String(), nil
	}
	// DNS names are rooted to prevent a local resolver's search suffixes from altering them.
	addrs, err := net.DefaultResolver.LookupNetIP(ctx, "ip", strings.TrimSuffix(host, ".")+".")
	if err != nil {
		return "", newAIVPNError("Не удалось определить адрес сервера VPN.")
	}
	for _, addr := range addrs {
		if isPublicAIVPNIP(addr) {
			return addr.Unmap().String(), nil
		}
	}
	return "", errAIVPNPublicIP
}

func vlessString(q url.Values, name, fallback string) string {
	if value := q.Get(name); value != "" {
		return value
	}
	return fallback
}

func aiVPNVLESSSettings(u *url.URL) (map[string]any, error) {
	if u.User == nil || !aiVPNUUID.MatchString(u.User.Username()) || u.Port() == "" || (u.Path != "" && u.Path != "/") {
		return nil, errAIVPNVLESS
	}
	if _, present := u.User.Password(); present {
		return nil, errAIVPNVLESS
	}
	q, err := url.ParseQuery(u.RawQuery)
	for _, values := range q {
		for _, value := range values {
			if strings.IndexFunc(value, unicode.IsControl) >= 0 {
				return nil, errAIVPNVLESS
			}
		}
	}
	security, network := vlessString(q, "security", "none"), vlessString(q, "type", "tcp")
	flow := q.Get("flow")
	if err != nil || vlessString(q, "encryption", "none") != "none" || vlessString(q, "headerType", "none") != "none" ||
		(flow != "" && flow != "xtls-rprx-vision" && flow != "xtls-rprx-vision-udp443") {
		return nil, errAIVPNVLESS
	}
	if network == "raw" {
		network = "tcp"
	}
	sni := vlessString(q, "sni", u.Hostname())
	if !validAIVPNHost(sni) {
		return nil, errAIVPNVLESS
	}
	tls := map[string]any{"serverName": sni, "fingerprint": vlessString(q, "fp", "chrome")}
	if value := q.Get("alpn"); value != "" {
		protos := strings.Split(value, ",")
		for _, p := range protos {
			if p != "h2" && p != "http/1.1" {
				return nil, errAIVPNVLESS
			}
		}
		tls["alpn"] = protos
	}
	stream := map[string]any{"network": network, "security": security}
	switch security {
	case "none":
	case "tls":
		stream["tlsSettings"] = tls
	case "reality":
		publicKey := q.Get("pbk")
		decoded, keyErr := base64.RawURLEncoding.DecodeString(publicKey)
		shortID, shortErr := hex.DecodeString(q.Get("sid"))
		if keyErr != nil || len(decoded) != 32 || shortErr != nil || len(shortID) > 8 {
			return nil, newAIVPNError("Проверьте публичный ключ и короткий ID в ссылке VLESS Reality.")
		}
		delete(tls, "alpn")
		tls["publicKey"] = publicKey
		tls["shortId"] = q.Get("sid")
		tls["spiderX"] = vlessString(q, "spx", "/")
		stream["realitySettings"] = tls
	default:
		return nil, errAIVPNVLESS
	}
	path := vlessString(q, "path", "/")
	host := q.Get("host")
	switch network {
	case "tcp":
	case "ws":
		if !strings.HasPrefix(path, "/") || len(path) > 4096 {
			return nil, errAIVPNVLESS
		}
		stream["wsSettings"] = map[string]any{"path": path, "host": vlessString(q, "host", sni)}
	case "grpc":
		stream["grpcSettings"] = map[string]any{"serviceName": q.Get("serviceName"), "multiMode": q.Get("mode") == "multi"}
	case "xhttp":
		settings, err := aiVPNXHTTPSettings(q, security, flow, path, host)
		if err != nil {
			return nil, err
		}
		stream["xhttpSettings"] = settings
	default:
		return nil, errAIVPNVLESS
	}
	return stream, nil
}

func aiVPNXHTTPSettings(q url.Values, security, flow, path, host string) (map[string]any, error) {
	errXHTTP := newAIVPNError("Проверьте настройки XHTTP в ссылке VLESS. Нужен TLS без отдельного сервера для загрузки.")
	mode := vlessString(q, "mode", "auto")
	if security != "tls" || flow != "" || !strings.HasPrefix(path, "/") || len(path) > 4096 || q.Has("downloadSettings") {
		return nil, errXHTTP
	}
	switch mode {
	case "auto", "packet-up", "stream-up", "stream-one":
	default:
		return nil, errXHTTP
	}
	settings := map[string]any{"path": path, "mode": mode}
	if host != "" {
		settings["host"] = host
	}
	var extra map[string]any
	if err := json.Unmarshal([]byte(vlessString(q, "extra", "{}")), &extra); err != nil || extra == nil {
		return nil, errXHTTP
	}
	if _, exists := extra["downloadSettings"]; exists {
		return nil, errXHTTP
	}
	safe := map[string]any{}
	copyAIVPNScalars(safe, extra, "xPaddingBytes", "noGRPCHeader", "scMaxEachPostBytes",
		"scMinPostsIntervalMs", "scMaxBufferedPosts", "scStreamUpServerSecs", "xPaddingObfsMode")
	if xmux, ok := extra["xmux"].(map[string]any); ok {
		limits := map[string]any{}
		copyAIVPNScalars(limits, xmux, "maxConcurrency", "maxConnections", "cMaxReuseTimes",
			"hMaxRequestTimes", "hMaxReusableSecs", "hKeepAlivePeriod")
		safe["xmux"] = limits
	}
	if len(safe) > 0 {
		settings["extra"] = safe
	}
	return settings, nil
}

func copyAIVPNScalars(dst, src map[string]any, keys ...string) {
	for _, key := range keys {
		switch value := src[key].(type) {
		case string, bool, float64:
			dst[key] = value
		}
	}
}

func aiVPNPort(u *url.URL) string {
	if port := u.Port(); port != "" {
		return port
	}
	switch u.Scheme {
	case "https":
		return "443"
	case "http":
		return "80"
	default:
		return "1080"
	}
}

func pinnedAIVPNTransport(host, ip, port string) *http.Transport {
	dialer := net.Dialer{Timeout: 6 * time.Second}
	return &http.Transport{
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			dialHost, dialPort, err := net.SplitHostPort(address)
			if err != nil || !strings.EqualFold(strings.TrimSuffix(dialHost, "."), strings.TrimSuffix(host, ".")) || dialPort != port {
				return nil, errAIVPNConnect
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip, port))
		},
		TLSHandshakeTimeout:    8 * time.Second,
		ResponseHeaderTimeout:  60 * time.Second,
		MaxResponseHeaderBytes: 64 * 1024,
		ForceAttemptHTTP2:      true,
	}
}

func downloadAIVPNSubscription(ctx context.Context, start *url.URL, ownerID int) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	u := start
	for redirects := 0; redirects <= 2; redirects++ {
		body, redirect, err := fetchAIVPNSubscription(ctx, u, ownerID)
		if err != nil || redirect == nil {
			return body, err
		}
		u = redirect
	}
	return nil, newAIVPNError("Слишком много перенаправлений при загрузке VPN-подписки.")
}

func fetchAIVPNSubscription(ctx context.Context, u *url.URL, ownerID int) ([]byte, *url.URL, error) {
	if u.Scheme != "https" || u.User != nil || u.Opaque != "" || u.Fragment != "" || !validAIVPNHost(u.Hostname()) {
		return nil, nil, newAIVPNError("Для VPN-подписки нужна HTTPS-ссылка без логина, пароля и фрагмента.")
	}
	ip, err := resolveAIVPNIP(ctx, u.Hostname())
	if err != nil {
		return nil, nil, err
	}
	t := pinnedAIVPNTransport(u.Hostname(), ip, aiVPNPort(u))
	defer t.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, nil, errAIVPNFormat
	}
	req.Header.Set("Accept", "text/plain, */*")
	req.Header.Set("User-Agent", "v2rayN/7")
	if ownerID > 0 {
		device := sha256.Sum256([]byte(fmt.Sprintf("okvion-ai-vpn-v1\x00%d\x00%s", ownerID, u.Host)))
		req.Header.Set("X-Hwid", hex.EncodeToString(device[:]))
		req.Header.Set("X-Device-Os", "Linux")
		req.Header.Set("X-Device-Model", "Okvion Sales")
	}
	resp, err := t.RoundTrip(req)
	if err != nil {
		return nil, nil, newAIVPNError("Не удалось загрузить VPN-подписку. Проверьте ссылку и доступность сервиса.")
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case 301, 302, 303, 307, 308:
		if redirect, err := resp.Location(); err == nil {
			return nil, redirect, nil
		}
		return nil, nil, newAIVPNError("Некорректное перенаправление VPN-подписки.")
	}
	if resp.Header.Get("X-Hwid-Limit-Exceeded") == "true" {
		return nil, nil, newAIVPNError("Лимит устройств VPN исчерпан. Проверьте подписку.")
	}
	if resp.Header.Get("X-Hwid-Not-Supported") == "true" {
		return nil, nil, newAIVPNError("VPN-провайдер не принял идентификатор устройства сервера.")
	}
	if resp.StatusCode != http.StatusOK {
		return nil, nil, newAIVPNError(fmt.Sprintf("VPN-подписка вернула HTTP %d. Проверьте срок её действия.", resp.StatusCode))
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, aiVPNSubscriptionLimit+1))
	if err != nil || len(body) > aiVPNSubscriptionLimit {
		return nil, nil, newAIVPNError("Не удалось прочитать список серверов VPN-подписки.")
	}
	return body, nil, nil
}

func aiVPNSubscriptionRoutes(contents []byte) []aiVPNRoute {
	read := func(text string) []aiVPNRoute {
		routes, seen := make([]aiVPNRoute, 0, 3), make(map[string]bool)
		for _, line := range strings.Split(strings.TrimPrefix(strings.TrimSpace(text), "\ufeff"), "\n") {
			line = strings.TrimSpace(line)
			if seen[line] {
				continue
			}
			route, err := parseAIVPNKey(line)
			if err != nil || route.subscription {
				continue
			}
			seen[line] = true
			routes = append(routes, route)
			if len(routes) == 32 {
				break
			}
		}
		return routes
	}
	raw := string(contents)
	if routes := read(raw); len(routes) > 0 {
		return routes
	}
	encoded := strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return r
	}, raw)
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if decoded, err := enc.DecodeString(encoded); err == nil {
			return read(string(decoded))
		}
	}
	return nil
}

type aiVPNTransport struct {
	route   aiVPNRoute
	ownerID int
}

func newAIVPNTransport(key string, ownerID int) (http.RoundTripper, error) {
	route, err := parseAIVPNKey(key)
	if err != nil {
		return nil, err
	}
	return &aiVPNTransport{route: route, ownerID: ownerID}, nil
}

func (v *aiVPNTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	fail := func(err error) (*http.Response, error) {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, err
	}
	if req.URL.Scheme != "https" || req.URL.User != nil || req.URL.Opaque != "" || !validAIVPNHost(req.URL.Hostname()) {
		return fail(newAIVPNError("Через VPN поддерживаются только HTTPS-адреса провайдеров ИИ."))
	}
	if ip, err := netip.ParseAddr(req.URL.Hostname()); err == nil && !isPublicAIVPNIP(ip) {
		return fail(newAIVPNError("Через VPN доступны только публичные HTTPS-адреса провайдеров ИИ."))
	}
	routes := []aiVPNRoute{v.route}
	if v.route.subscription {
		contents, err := downloadAIVPNSubscription(req.Context(), v.route.url, v.ownerID)
		if err != nil {
			return fail(err)
		}
		routes = aiVPNSubscriptionRoutes(contents)
	}
	return roundTripAIVPNRoutes(req, routes, openAIVPNRoute)
}

type aiVPNRouteOpener func(requestCtx, setupCtx context.Context, route aiVPNRoute) (http.RoundTripper, func(), error)

func roundTripAIVPNRoutes(req *http.Request, routes []aiVPNRoute, open aiVPNRouteOpener) (*http.Response, error) {
	var lastErr error = newAIVPNError("В подписке нет поддерживаемых серверов VPN.")
	setupCtx, cancelSetup := context.WithTimeout(req.Context(), 20*time.Second)
	defer cancelSetup()
	setupDeadline, _ := setupCtx.Deadline()
	hasBody := req.Body != nil && req.Body != http.NoBody
	canRetry := len(routes) > 1 && (!hasBody || req.GetBody != nil)
	attempts := 0
	defer func() {
		if attempts == 0 && req.Body != nil {
			_ = req.Body.Close()
		}
	}()

	for _, route := range routes {
		if setupCtx.Err() != nil || attempts >= 3 {
			break
		}
		t, closeRoute, err := open(req.Context(), setupCtx, route)
		if err != nil {
			lastErr = err
			continue
		}
		attemptCtx, cancelAttempt := context.WithCancel(req.Context())
		cleanup := func() {
			cancelAttempt()
			closeRoute()
		}
		var connected atomic.Bool
		attemptCtx = httptrace.WithClientTrace(attemptCtx, &httptrace.ClientTrace{
			GotConn:      func(httptrace.GotConnInfo) { connected.Store(true) },
			WroteHeaders: func() { connected.Store(true) },
		})
		attempt := req.Clone(attemptCtx)
		if attempts > 0 && hasBody {
			attempt.Body, err = req.GetBody()
			if err != nil {
				cleanup()
				return nil, newAIVPNError("Не удалось подготовить повторное подключение через VPN.")
			}
		}
		attempts++
		var timer *time.Timer
		if canRetry {
			timer = time.AfterFunc(min(6*time.Second, time.Until(setupDeadline)), func() {
				if !connected.Load() {
					cancelAttempt()
				}
			})
		}
		resp, err := t.RoundTrip(attempt)
		if timer != nil {
			timer.Stop()
		}
		if err != nil {
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			cleanup()
			if req.Context().Err() != nil {
				return nil, req.Context().Err()
			}
			// A provider connection may already have carried a billable request.
			// Retry only connection setup failures, even if no response was returned.
			if !canRetry || connected.Load() || resp != nil {
				return nil, errAIVPNConnect
			}
			lastErr = errAIVPNConnect
			continue
		}
		resp.Body = &aiVPNResponseBody{ReadCloser: resp.Body, cleanup: cleanup, remaining: aiVPNResponseLimit}
		return resp, nil
	}
	if req.Context().Err() != nil {
		return nil, req.Context().Err()
	}
	return nil, lastErr
}

func openAIVPNRoute(requestCtx, setupCtx context.Context, route aiVPNRoute) (http.RoundTripper, func(), error) {
	u := route.url
	ip, err := resolveAIVPNIP(setupCtx, u.Hostname())
	if err != nil {
		return nil, nil, err
	}
	if route.vless != nil {
		localProxy, stop, err := startAIVPNXray(requestCtx, setupCtx, route, ip)
		if err != nil {
			return nil, nil, err
		}
		t := pinnedAIVPNTransport(localProxy.Hostname(), "127.0.0.1", localProxy.Port())
		t.Proxy = http.ProxyURL(localProxy)
		return t, func() {
			t.CloseIdleConnections()
			stop()
		}, nil
	}
	t := pinnedAIVPNTransport(u.Hostname(), ip, aiVPNPort(u))
	t.Proxy = http.ProxyURL(u)
	return t, t.CloseIdleConnections, nil
}

type aiVPNResponseBody struct {
	io.ReadCloser
	cleanup   func()
	once      sync.Once
	remaining int
}

func (r *aiVPNResponseBody) Read(b []byte) (int, error) {
	if len(b) > r.remaining+1 {
		b = b[:r.remaining+1]
	}
	n, err := r.ReadCloser.Read(b)
	if n > r.remaining {
		n, err = r.remaining, errAIVPNLargeReply
	}
	r.remaining -= n
	if err != nil {
		_ = r.Close()
	}
	return n, err
}

func (r *aiVPNResponseBody) Close() error {
	var err error
	r.once.Do(func() {
		err = r.ReadCloser.Close()
		r.cleanup()
	})
	return err
}

func startAIVPNXray(requestCtx, setupCtx context.Context, route aiVPNRoute, ip string) (*url.URL, func(), error) {
	path, err := exec.LookPath("xray")
	if err != nil {
		return nil, nil, newAIVPNError("Для VLESS на сервере нужен Xray. Используйте обновлённый образ сервера или адрес прокси.")
	}
	select {
	case aiVPNXraySlots <- struct{}{}:
	case <-setupCtx.Done():
		return nil, nil, errAIVPNConnect
	}
	release := func() { <-aiVPNXraySlots }
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		release()
		return nil, nil, errAIVPNConnect
	}
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	var secret [24]byte
	if _, err := rand.Read(secret[:]); err != nil {
		release()
		return nil, nil, errAIVPNConnect
	}
	password := hex.EncodeToString(secret[:])
	remotePort, _ := strconv.Atoi(route.url.Port())
	config := map[string]any{
		"log": map[string]any{"loglevel": "none"},
		"inbounds": []any{map[string]any{
			"listen": "127.0.0.1", "port": port, "protocol": "socks",
			"settings": map[string]any{"auth": "password", "accounts": []any{map[string]any{"user": "sales", "pass": password}}},
		}},
		"outbounds": []any{map[string]any{
			"protocol": "vless", "streamSettings": route.vless,
			"settings": map[string]any{"vnext": []any{map[string]any{
				"address": ip, "port": remotePort, "users": []any{map[string]any{
					"id": route.url.User.Username(), "encryption": "none", "flow": route.url.Query().Get("flow"),
				}},
			}}},
		}},
	}
	payload, err := json.Marshal(config)
	if err != nil {
		release()
		return nil, nil, errAIVPNVLESS
	}
	processCtx, stop := context.WithCancel(requestCtx)
	cmd := exec.CommandContext(processCtx, path, "run", "-c", "stdin:")
	cmd.Env = []string{}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = bytes.NewReader(payload), io.Discard, io.Discard
	if err := cmd.Start(); err != nil {
		stop()
		release()
		return nil, nil, errAIVPNConnect
	}
	exited := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		release()
		close(exited)
	}()
	local := &url.URL{Scheme: "socks5h", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), User: url.UserPassword("sales", password)}
	if waitAIVPNXray(setupCtx, exited, local.Host, password) {
		return local, stop, nil
	}
	stop()
	return nil, nil, newAIVPNError("Не удалось запустить подключение VLESS. Проверьте настройки VPN-сервера.")
}

func waitAIVPNXray(ctx context.Context, exited <-chan struct{}, addr, password string) bool {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()
	dialer := net.Dialer{Timeout: 100 * time.Millisecond}
	for {
		select {
		case <-ctx.Done():
			return false
		case <-exited:
			return false
		case <-ticker.C:
			if probeAIVPNXray(ctx, &dialer, addr, password) {
				return true
			}
		}
	}
}

func probeAIVPNXray(ctx context.Context, dialer *net.Dialer, addr, password string) bool {
	conn, err := dialer.DialContext(ctx, "tcp", addr)
	if err != nil {
		return false
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(100 * time.Millisecond))

	var reply [2]byte
	if _, err := conn.Write([]byte{5, 1, 2}); err != nil {
		return false
	}
	if _, err := io.ReadFull(conn, reply[:]); err != nil || reply != [2]byte{5, 2} {
		return false
	}
	const user = "sales"
	hello := append([]byte{1, byte(len(user))}, user...)
	hello = append(hello, byte(len(password)))
	hello = append(hello, password...)
	if _, err := conn.Write(hello); err != nil {
		return false
	}
	_, err = io.ReadFull(conn, reply[:])
	return err == nil && reply == [2]byte{1, 0}
}
