#!/usr/bin/env python3
"""Minimal local HTTP server for LiquidAI vision decision models (d1-2B / d1-3B).

Exposes:
  GET  /health         -> {"ok": true, "model": "...", "device": "..."}
  POST /v1/systemone   -> {"answers": {...}, "ms": 123}
  POST /               -> same as /v1/systemone (backward compatibility)

Usage:
  pip install torch transformers pillow
  python examples/local_d1_server.py --model LiquidAI/d1-2B --port 8787
"""

import argparse
import base64
import io
import json
import os
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import torch
from PIL import Image
from transformers import AutoModel


def pick_device(requested: str) -> str:
    if requested != "auto":
        return requested
    if torch.backends.mps.is_available():
        return "mps"
    if torch.cuda.is_available():
        return "cuda"
    return "cpu"


def main() -> None:
    parser = argparse.ArgumentParser(description="Local LiquidAI d1 vision decision server")
    parser.add_argument("--model", default="LiquidAI/d1-2B", help="Hugging Face repo ID or local snapshot path")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--device", default="auto", choices=["auto", "mps", "cuda", "cpu"])
    args = parser.parse_args()

    device = pick_device(args.device)
    dtype = torch.bfloat16 if device in ("mps", "cuda") else torch.float32

    t0 = time.time()
    model = AutoModel.from_pretrained(args.model, trust_remote_code=True, dtype=dtype).to(device)
    print(f"LOADED {args.model} on {device} in {time.time() - t0:.1f}s", flush=True)

    use_media_arg = "d1-2B" in args.model or "lfm3" in args.model.lower()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *fmt_args) -> None:
            pass

        def _reply(self, status: int, payload: dict) -> None:
            data = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            if self.path.rstrip("/") == "/health":
                self._reply(200, {"ok": True, "model": args.model, "device": device})
                return
            self._reply(404, {"error": "Not found"})

        def do_POST(self) -> None:
            route = self.path.split("?", 1)[0].rstrip("/")
            if route not in ("", "/v1/systemone"):
                self._reply(404, {"error": f"Unknown route: {self.path}"})
                return

            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            if body.get("shutdown"):
                self._reply(200, {"ok": True})
                os._exit(0)

            state = body["state"]
            questions = body["questions"]
            imgs = []
            for data_url in body.get("images", []):
                b64 = data_url.split(",", 1)[1] if "," in data_url else data_url
                imgs.append(Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGB"))

            t = time.time()
            if use_media_arg:
                out = model.system_one(state, questions, media=imgs)
            else:
                out = model.system_one(state, questions, images=imgs)
            ms = int((time.time() - t) * 1000)

            self._reply(200, {"answers": out["answers"], "ms": ms})

    print(f"LOCAL_D1_READY {args.model} on http://{args.host}:{args.port}/v1/systemone", flush=True)
    HTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
