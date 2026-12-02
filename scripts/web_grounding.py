"""Opt-in privacy-first web search and URL-to-markdown grounding for Fern Chat."""
from __future__ import annotations

import html
from html.parser import HTMLParser
import ipaddress
import json
import os
import re
import socket
import urllib.parse
import urllib.request
from typing import Any

_USER_AGENT = "FernDesktop/1.0 (+https://fern.local)"
_MAX_HTML_BYTES = 2 * 1024 * 1024


def _is_public_ip(ip_str: str) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    # `is_global` explicitly rejects RFC 6598 CGNAT (100.64.0.0/10), loopback, link-local,
    # private RFC 1918, unspecified, multicast, and reserved ranges on Python 3.12+.
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return bool(ip.is_global and not ip.is_multicast and not ip.is_private and not ip.is_loopback and not ip.is_link_local and not ip.is_reserved)


def _validate_public_url(raw_url: str) -> str:
    url = str(raw_url or "").strip()
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("Provide a valid http:// or https:// URL.")
    host = parsed.hostname.lower().strip(".")
    if host in ("localhost", "localhost.localdomain") or host.endswith(".local") or host.endswith(".internal"):
        raise ValueError("Localhost and private network URLs cannot be fetched by web grounding.")
    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80))
    except socket.gaierror as exc:
        raise ValueError(f"Could not resolve host '{host}'.") from exc
    if not infos:
        raise ValueError(f"Could not resolve host '{host}'.")
    for _, _, _, _, sockaddr in infos:
        if not _is_public_ip(sockaddr[0]):
            raise ValueError("Private or internal network addresses are blocked.")
    return url


class _MarkdownHTMLParser(HTMLParser):
    """Linear-time HTML-to-markdown extractor immune to regex backtracking."""

    _SKIP_TAGS = frozenset({"script", "style", "noscript", "svg", "nav", "footer", "aside", "header"})
    _BLOCK_TAGS = frozenset({"p", "div", "section", "article", "br", "tr", "hr"})

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.title_parts: list[str] = []
        self.out: list[str] = []
        self._skip_depth = 0
        self._in_title = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if t == "title":
            self._in_title = True
            return
        if t in self._SKIP_TAGS:
            self._skip_depth += 1
            return
        if self._skip_depth > 0:
            return
        if t == "h1":
            self.out.append("\n\n# ")
        elif t == "h2":
            self.out.append("\n\n## ")
        elif t == "h3":
            self.out.append("\n\n### ")
        elif t == "pre":
            self.out.append("\n\n```\n")
        elif t == "li":
            self.out.append("\n- ")
        elif t in self._BLOCK_TAGS:
            self.out.append("\n")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        # Self-closing tags (e.g., <svg/>) must never increment _skip_depth permanently.
        t = tag.lower()
        if self._skip_depth == 0 and t in self._BLOCK_TAGS:
            self.out.append("\n")

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "title":
            self._in_title = False
            return
        if t in self._SKIP_TAGS:
            self._skip_depth = max(0, self._skip_depth - 1)
            return
        if self._skip_depth > 0:
            return
        if t in ("h1", "h2", "h3"):
            self.out.append("\n\n")
        elif t == "pre":
            self.out.append("\n```\n\n")
        elif t in ("p", "div", "section", "article", "tr"):
            self.out.append("\n")

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self.title_parts.append(data)
        elif self._skip_depth == 0:
            self.out.append(data)


def _html_to_markdown(raw_html: str) -> tuple[str, str]:
    parser = _MarkdownHTMLParser()
    parser.feed(raw_html)
    parser.close()
    title = re.sub(r"\s+", " ", "".join(parser.title_parts)).strip()
    combined = "".join(parser.out)
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in combined.splitlines()]
    text = "\n".join(line for line in lines if line)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return title, text


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Re-validate every HTTP redirect target against SSRF/private-network rules."""

    max_redirections = 5

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        resolved = urllib.parse.urljoin(req.full_url, str(newurl))
        _validate_public_url(resolved)
        return super().redirect_request(req, fp, code, msg, headers, resolved)


# Explicitly bypass host HTTP/HTTPS proxies so SSRF protections cannot be bypassed via env proxy.
_SAFE_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _SafeRedirectHandler())


def _verify_connected_peer(resp: Any) -> None:
    """Defense-in-depth against DNS rebinding TOCTOU: fail-closed check of actual connected peer IP."""
    fp = getattr(resp, "fp", None)
    raw = getattr(fp, "raw", None)
    sock = getattr(raw, "_sock", None)
    if sock is None:
        return
    try:
        peer = sock.getpeername()
    except OSError as exc:
        raise ValueError("Could not verify connected peer address.") from exc
    if not isinstance(peer, tuple) or not peer or not _is_public_ip(str(peer[0])):
        raise ValueError("Connected peer resolved to a private or internal network address.")


def fetch_url_markdown(raw_url: str, *, timeout: float = 10.0) -> dict[str, Any]:
    url = _validate_public_url(raw_url)
    req = urllib.request.Request(url, headers={"User-Agent": _USER_AGENT, "Accept": "text/html,text/plain,application/json;q=0.9,*/*;q=0.5"})
    with _SAFE_OPENER.open(req, timeout=timeout) as resp:
        _verify_connected_peer(resp)
        final_url = resp.geturl() or url
        _validate_public_url(final_url)
        ctype = (resp.headers.get("Content-Type") or "").lower()
        raw = resp.read(_MAX_HTML_BYTES)
    text = raw.decode("utf-8", errors="replace")
    if "html" in ctype:
        title, md = _html_to_markdown(text)
    else:
        title = urllib.parse.urlparse(final_url).path.rsplit("/", 1)[-1] or final_url
        md = text.strip()
    md = md[:24_000]
    return {
        "url": final_url,
        "title": title or urllib.parse.urlparse(final_url).hostname or final_url,
        "markdown": md,
        "chars": len(md),
    }


def _safe_result_url(raw_url: str) -> str:
    url = str(raw_url or "").strip()
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return ""
    return url


def search_web_local(query: str, *, max_results: int = 5, timeout: float = 10.0) -> dict[str, Any]:
    clean_query = str(query or "").strip()[:300]
    if not clean_query:
        raise ValueError("Provide a search query.")
    limit = max(1, min(int(max_results or 5), 10))

    searxng = os.environ.get("FERN_SEARXNG_URL", "").strip().rstrip("/")
    if searxng:
        parsed_sx = urllib.parse.urlparse(searxng)
        if parsed_sx.scheme not in ("http", "https") or not parsed_sx.hostname:
            raise ValueError("FERN_SEARXNG_URL must be an http:// or https:// URL.")
        url = f"{searxng}/search?q={urllib.parse.quote_plus(clean_query)}&format=json"
        req = urllib.request.Request(url, headers={"User-Agent": _USER_AGENT})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read(1024 * 1024).decode("utf-8", errors="replace"))
        results = []
        for item in (data.get("results") or [])[:limit]:
            if not isinstance(item, dict):
                continue
            safe_url = _safe_result_url(str(item.get("url") or ""))
            if safe_url:
                results.append({
                    "title": str(item.get("title") or "").strip()[:160],
                    "url": safe_url,
                    "snippet": str(item.get("content") or "").strip()[:400],
                })
        return {"query": clean_query, "results": results}

    # Privacy-first DuckDuckGo HTML endpoint (no API key required)
    ddg_url = f"https://html.duckduckgo.com/html/?q={urllib.parse.quote_plus(clean_query)}"
    req = urllib.request.Request(ddg_url, headers={"User-Agent": _USER_AGENT})
    with _SAFE_OPENER.open(req, timeout=timeout) as resp:
        body = resp.read(1024 * 1024).decode("utf-8", errors="replace")

    results = []
    # Match DuckDuckGo HTML result blocks
    blocks = re.findall(r'<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>(.*?)</a>.*?<a[^>]*class="result__snippet"[^>]*>(.*?)</a>', body, flags=re.IGNORECASE | re.DOTALL)
    if not blocks:
        blocks = re.findall(r'<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>(.*?)</a>.*?<div[^>]*class="result__snippet"[^>]*>(.*?)</div>', body, flags=re.IGNORECASE | re.DOTALL)
    for href, raw_title, raw_snippet in blocks[:limit]:
        resolved_url = html.unescape(href)
        if "uddg=" in resolved_url:
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(resolved_url).query)
            if qs.get("uddg"):
                resolved_url = qs["uddg"][0]
        safe_url = _safe_result_url(resolved_url)
        title = html.unescape(re.sub(r"<[^>]+>", "", raw_title)).strip()
        snippet = html.unescape(re.sub(r"<[^>]+>", "", raw_snippet)).strip()
        if safe_url and title:
            results.append({"title": title[:160], "url": safe_url, "snippet": snippet[:400]})
    return {"query": clean_query, "results": results}
