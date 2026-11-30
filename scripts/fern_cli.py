#!/usr/bin/env python3
"""Fern CLI — manage local AI models, hardware telemetry, Hugging Face discovery, and OpenAI/Anthropic serving."""
from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))


def _fmt_bytes(num: int | None) -> str:
    if not num or num <= 0:
        return "n/a"
    units = ("B", "KB", "MB", "GB", "TB")
    val = float(num)
    for unit in units:
        if val < 1024 or unit == units[-1]:
            return f"{val:.1f} {unit}"
        val /= 1024
    return f"{val:.1f} TB"


def cmd_hardware(_args: argparse.Namespace) -> int:
    import hardware_inventory

    hw = hardware_inventory.probe_hardware(force_refresh=True, include_openvino=True)
    mem = hw.get("memory") or {}
    print(f"Platform:  {hw['platform']} ({hw['arch']}) · {hw['cpu']['logicalCores']} logical cores")
    print(f"RAM:       {_fmt_bytes(mem.get('availableBytes'))} free / {_fmt_bytes(mem.get('totalBytes'))} total")
    gpus = hw.get("gpus") or []
    if gpus:
        for gpu in gpus:
            print(f"GPU:       {gpu['name']} ({gpu['deviceType']}) · {_fmt_bytes(gpu.get('totalMemoryBytes'))}")
    else:
        print("GPU:       None detected")
    npu = hw.get("npu") or {}
    print(f"NPU:       {npu['name'] if npu.get('available') else 'Not detected'}")
    return 0


def cmd_ls(_args: argparse.Namespace) -> int:
    import api_server

    models = api_server.TEXT_MODEL_REGISTRY.snapshot()
    if not models:
        print("No local text models registered yet. Use `fern search <query>` or open Fern -> Models.")
        return 0
    for model in models:
        fmt = str(model.get("format") or "openvino").upper()
        vision = " · Vision" if model.get("supportsVision") else ""
        status = "" if model.get("installed", True) else " [missing]"
        print(f"  {model['id']:<20}  {fmt:<8}  {model.get('name', '')}{vision}{status}")
    return 0


def cmd_search(args: argparse.Namespace) -> int:
    import hf_model_hub

    query = " ".join(args.query).strip()
    results = hf_model_hub.search_gguf_models(query, limit=args.limit)
    if not results:
        print("No matching Hugging Face GGUF models found.")
        return 0
    for item in results:
        badges = []
        if item["supportsVision"]:
            badges.append("Vision")
        if item["supportsReasoning"]:
            badges.append("Reasoning")
        suffix = f"  [{', '.join(badges)}]" if badges else ""
        print(f"  {item['repoId']:<48}  {item['downloads']:>8} dl  {item['likes']:>5} likes{suffix}")
    return 0


def cmd_inspect(args: argparse.Namespace) -> int:
    import hf_model_hub

    info = hf_model_hub.inspect_gguf_repo(args.repo, context_size=args.context)
    print(f"Repository: {info['repoId']} (context: {info['contextSize']} tokens)")
    if not info["files"]:
        print("  No GGUF weight files found.")
        return 0
    for item in info["files"]:
        star = "*" if item["path"] == info["recommendedFile"] else " "
        fit = item["fit"]
        print(f" {star} {item['quant']:<8}  {_fmt_bytes(item['bytes']):>9}  {fit['label']:<20}  {item['filename']}")
    if info["projectors"]:
        print("Vision projectors:")
        for proj in info["projectors"]:
            print(f"   mmproj    {_fmt_bytes(proj['bytes']):>9}  {proj['filename']}")
    return 0


def cmd_serve(args: argparse.Namespace) -> int:
    import api_server

    status = api_server.LOCAL_AI_SERVER.start(
        host=args.host,
        port=args.port,
        cors=not args.no_cors,
        api_key=args.api_key or "",
    )
    print(f"Fern Local AI Server listening on {status['baseUrl']}", flush=True)
    print(f"  OpenAI base URL:    {status['openaiBaseUrl']}", flush=True)
    print(f"  Anthropic base URL: {status['anthropicBaseUrl']}", flush=True)
    try:
        while True:
            import time
            time.sleep(1)
    except KeyboardInterrupt:
        api_server.LOCAL_AI_SERVER.stop()
        api_server.TEXT_GENERATION_WORKER.close()
    return 0


def cmd_chat(args: argparse.Namespace) -> int:
    url = f"http://{args.host}:{args.port}/v1/chat/completions"
    payload = {
        "model": args.model or "",
        "messages": [{"role": "user", "content": " ".join(args.prompt)}],
        "stream": True,
    }
    headers = {"Content-Type": "application/json"}
    if args.api_key:
        headers["Authorization"] = f"Bearer {args.api_key}"
    req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=180) as response:
            for raw in response:
                line = raw.decode("utf-8", errors="replace").strip()
                if not line.startswith("data:"):
                    continue
                body = line[5:].strip()
                if body == "[DONE]":
                    break
                chunk = json.loads(body)
                delta = ((chunk.get("choices") or [{}])[0].get("delta") or {}).get("content")
                if delta:
                    print(delta, end="", flush=True)
            print()
            return 0
    except urllib.error.URLError as error:
        print(f"Could not reach Fern server at {url}: {error}", file=sys.stderr)
        return 1


def cmd_mcp_serve(_args: argparse.Namespace) -> int:
    import fern_mcp_server

    return fern_mcp_server.serve_stdio()


def cmd_bench(args: argparse.Namespace) -> int:
    import time

    url = f"http://{args.host}:{args.port}/v1/chat/completions"
    payload = {
        "model": args.model or "",
        "messages": [{"role": "user", "content": "Write a concise 120-word explanation of how GPU matrix multiplication works."}],
        "max_tokens": int(args.max_tokens),
        "temperature": 0.0,
        "stream": True,
    }
    headers = {"Content-Type": "application/json"}
    if args.api_key:
        headers["Authorization"] = f"Bearer {args.api_key}"
    req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers)
    t0 = time.perf_counter()
    ttft: float | None = None
    chunks = 0
    try:
        with urllib.request.urlopen(req, timeout=180) as response:
            for raw in response:
                line = raw.decode("utf-8", errors="replace").strip()
                if not line.startswith("data:"):
                    continue
                body = line[5:].strip()
                if body == "[DONE]":
                    break
                data = json.loads(body)
                delta = ((data.get("choices") or [{}])[0].get("delta") or {}).get("content")
                if delta:
                    if ttft is None:
                        ttft = (time.perf_counter() - t0) * 1000
                    chunks += 1
        total_s = max(0.001, time.perf_counter() - t0)
        decode_s = max(0.001, total_s - ((ttft or 0) / 1000))
        tps = chunks / decode_s
        print(f"TTFT:          {ttft or 0:.0f} ms")
        print(f"Output chunks: {chunks}")
        print(f"Decode speed:  {tps:.1f} tok/s")
        print(f"Total time:    {total_s:.2f} s")
        return 0
    except urllib.error.URLError as error:
        print(f"Could not reach Fern server at {url}: {error}", file=sys.stderr)
        return 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="fern", description="Fern local AI studio & server CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_hw = sub.add_parser("hardware", help="Inspect GPUs, Intel NPU, and system memory")
    p_hw.set_defaults(func=cmd_hardware)

    p_ls = sub.add_parser("ls", help="List installed local text models")
    p_ls.set_defaults(func=cmd_ls)

    p_search = sub.add_parser("search", help="Search Hugging Face GGUF models")
    p_search.add_argument("query", nargs="*", help="Search terms")
    p_search.add_argument("--limit", type=int, default=12)
    p_search.set_defaults(func=cmd_search)

    p_inspect = sub.add_parser("inspect", help="Inspect GGUF quants and GPU VRAM fit for a Hugging Face repo")
    p_inspect.add_argument("repo", help="Hugging Face repo (owner/model)")
    p_inspect.add_argument("--context", type=int, default=8192)
    p_inspect.set_defaults(func=cmd_inspect)

    p_serve = sub.add_parser("serve", help="Run the OpenAI & Anthropic compatible local server")
    p_serve.add_argument("--host", default="127.0.0.1")
    p_serve.add_argument("--port", type=int, default=1234)
    p_serve.add_argument("--api-key", default="")
    p_serve.add_argument("--no-cors", action="store_true")
    p_serve.set_defaults(func=cmd_serve)

    p_chat = sub.add_parser("chat", help="Send a streaming chat prompt to a running Fern server")
    p_chat.add_argument("prompt", nargs="+")
    p_chat.add_argument("--model", default="")
    p_chat.add_argument("--host", default="127.0.0.1")
    p_chat.add_argument("--port", type=int, default=1234)
    p_chat.add_argument("--api-key", default="")
    p_chat.set_defaults(func=cmd_chat)

    p_mcp = sub.add_parser("mcp-serve", help="Run Fern as a stdio MCP server for external agents")
    p_mcp.set_defaults(func=cmd_mcp_serve)

    p_bench = sub.add_parser("bench", help="Benchmark TTFT and decode tok/s against a running Fern server")
    p_bench.add_argument("--model", default="")
    p_bench.add_argument("--max-tokens", type=int, default=160)
    p_bench.add_argument("--host", default="127.0.0.1")
    p_bench.add_argument("--port", type=int, default=1234)
    p_bench.add_argument("--api-key", default="")
    p_bench.set_defaults(func=cmd_bench)

    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
