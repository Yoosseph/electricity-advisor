FROM python:3.12-slim
RUN useradd -m -u 1000 user && mkdir -p /home/user/app && chown user /home/user/app
USER user
ENV HOME=/home/user PATH=/home/user/.local/bin:$PATH
WORKDIR /home/user/app
COPY --chown=user requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# the ONNX model (onnx/) and the ready-made tokenizer and config (tok/), made by export_onnx.py, pinned to one version
RUN python -c "from huggingface_hub import snapshot_download; snapshot_download('mowaab/xlm-roberta-large-xnli-onnx', revision='b44a23f1e310deb23c04d3e57161fce03f32ce6e', local_dir='.', allow_patterns=['onnx/*', 'tok/*'])"
COPY --chown=user app.py .
ENV HF_HUB_OFFLINE=1 BACKEND=onnx
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "7860"]
