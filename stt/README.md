# GigaAM v4 CTC INT8

CPU-only STT service, separate from the banking app. `GET /health` reports readiness; `POST /transcribe` accepts raw audio bytes (WAV, WebM, MP4 and other FFmpeg-supported audio). Response: `{ text, model, duration }`. Limit: 5 MiB and 30 seconds; one transcription at a time. Audio is not retained.

Weights: [`ai-babai/gigaam-v4-onnx`](https://huggingface.co/ai-babai/gigaam-v4-onnx/tree/b383b237364db47ff2e0682cde51be5396c97b7b/ctc-e2e), revision `b383b237364db47ff2e0682cde51be5396c97b7b`: `ctc-e2e/model.int8.onnx` with matching `preprocessor.onnx` and `tokens.txt`. The [GitHub release](https://github.com/zarsich/hackaton-vadarod/releases/tag/gigaam-v4-ctc-int8-b383b237) packages these files with the MIT license and upstream Apache license and notices. [`model.sha256`](model.sha256) pins the three runtime files and the MIT license.

See [deployment](../docs/DEPLOYMENT.md) for installing the release and updating Saldo.

Server deployment: `/opt/saldo/models/gigaam-v4-ctc-int8`, read-only mount `/models`; container `saldo-stt`; endpoint `127.0.0.1:8001`. The STT port is intentionally not public.

```sh
curl --fail http://127.0.0.1:8001/health
curl --fail -H 'Content-Type: audio/wav' --data-binary @speech.wav http://127.0.0.1:8001/transcribe
```

Browser microphone capture needs HTTPS or localhost. Saldo uses server recognition when `SALDO_STT_URL=http://saldo-stt:8001` is configured. `GET /api/stt` reports whether it is enabled. `POST /api/stt` forwards bounded audio to this private service. The browser records at most 29 seconds; the result is an editable draft and is never sent as a chat message automatically.

Deployed browser address: `https://45-92-140-188.sslip.io/`, served through Caddy with an automatically issued public certificate. The plain IP over HTTP remains available for text input.
