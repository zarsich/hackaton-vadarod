"""Bounded, CPU-only GigaAM v4 CTC INT8 HTTP service. No audio is retained."""
import json
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import groupby
from pathlib import Path

import numpy as np
import onnxruntime as ort

MODEL = Path('/models')
MAX_BYTES = 5 * 1024 * 1024
SAMPLE_RATE = 16000
MAX_SAMPLES = 30 * SAMPLE_RATE
lock = threading.Lock()


def session(name):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    return ort.InferenceSession(str(MODEL / name), options, providers=['CPUExecutionProvider'])


frontend = session('preprocessor.onnx')
asr = session('model.int8.onnx')
blank = int(asr.get_modelmeta().custom_metadata_map['blank_id'])
tokens = {}
for line in (MODEL / 'tokens.txt').read_text(encoding='utf-8').splitlines():
    token, index = line.rsplit(' ', 1)
    tokens[int(index)] = token.replace('▁', ' ')


def transcribe(data):
    with tempfile.TemporaryFile() as audio:
        audio.write(data)
        audio.seek(0)
        result = subprocess.run([
            'ffmpeg', '-nostdin', '-v', 'error', '-threads', '1', '-protocol_whitelist', 'pipe',
            '-i', 'pipe:0', '-t', '30.1', '-ac', '1', '-ar', str(SAMPLE_RATE), '-f', 'f32le', 'pipe:1',
        ], stdin=audio, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15, check=True)
    samples = np.frombuffer(result.stdout, dtype='<f4').copy()
    if not 320 <= samples.size <= MAX_SAMPLES:
        raise ValueError('Audio must be 20 milliseconds to 30 seconds long.')
    features, lengths = frontend.run(None, {
        'waveforms': samples[None, :], 'waveform_lengths': np.array([samples.size], dtype=np.int64),
    })
    probabilities, encoded = asr.run(None, {'features': features, 'feature_lengths': lengths})
    labels = probabilities[0, :int(encoded[0])].argmax(axis=-1)
    text = ''.join(tokens[label] for label, _ in groupby(labels) if label != blank).strip()
    return {'text': text, 'model': 'GigaAM-v4-CTC-INT8', 'duration': round(samples.size / SAMPLE_RATE, 3)}


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, *_args):
        pass

    def send_json(self, code, body):
        payload = json.dumps(body, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(payload)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == '/health':
            self.send_json(200, {'ready': True, 'model': 'GigaAM-v4-CTC-INT8', 'maxSeconds': 30})
        else:
            self.send_json(404, {'error': 'Not found'})

    def do_POST(self):
        if self.path != '/transcribe':
            return self.send_json(404, {'error': 'Not found'})
        try:
            size = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            size = 0
        if not 0 < size <= MAX_BYTES:
            return self.send_json(413, {'error': 'Send an audio file of at most 5 MiB.'})
        if not lock.acquire(blocking=False):
            return self.send_json(429, {'error': 'Recognition busy. Try again shortly.'})
        try:
            data = self.rfile.read(size)
            if len(data) != size:
                raise ValueError('Incomplete audio upload')
            result = transcribe(data)
        except (ValueError, subprocess.SubprocessError, TimeoutError):
            self.send_json(400, {'error': 'Invalid audio, or duration outside 20 ms to 30 seconds.'})
        except Exception:
            self.send_json(500, {'error': 'Recognition failed'})
        else:
            self.send_json(200, result)
        finally:
            lock.release()


print('GigaAM v4 CTC INT8 ready on port 8001', flush=True)
ThreadingHTTPServer(('0.0.0.0', 8001), Handler).serve_forever()
