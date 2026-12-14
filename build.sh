#!/bin/sh
# VCR build step. Installs Python dependencies next to the code (PYTHONPATH in vcr.yml)
# and downloads the free, local models: llama.cpp + a small LLM, Kokoro, and Moonshine.
set -eu
LLAMA_CPP_RELEASE=b13146
LLM_URL="https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF/resolve/main/Llama-3.2-3B-Instruct-Q4_K_M.gguf"
KOKORO_URL="https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"

python3 -m pip install --no-cache-dir -r requirements.txt -t pydeps

mkdir -p models bin
[ -f models/kokoro-v1.0.int8.onnx ] || curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o models/kokoro-v1.0.int8.onnx "$KOKORO_URL/kokoro-v1.0.int8.onnx"
[ -f models/voices-v1.0.bin ] || curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o models/voices-v1.0.bin "$KOKORO_URL/voices-v1.0.bin"
[ -f models/llm.gguf ] || curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o models/llm.gguf "$LLM_URL"

curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 "https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_CPP_RELEASE/llama-$LLAMA_CPP_RELEASE-bin-ubuntu-x64.tar.gz" | tar -xz -C bin --strip-components=1
echo "llama-server libraries:"; LD_LIBRARY_PATH=bin ldd bin/llama-server | grep -i "not found" || echo "all found"

# Download the Moonshine speech-to-text model now, so the first call doesn't wait for it.
MOONSHINE_VOICE_CACHE="$(pwd)/models/moonshine" PYTHONPATH="$(pwd)/pydeps" python3 -c "
from moonshine_voice import get_model_for_language, string_to_model_arch
for arch in ('base', 'small-streaming'):
    print(get_model_for_language('en', string_to_model_arch(arch)))"
