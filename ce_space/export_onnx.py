"""Export the cross-encoder to ONNX and fuse it for ONNX Runtime (onnx/ce_fused.onnx). Already done: the result is on
https://huggingface.co/mowaab/xlm-roberta-large-xnli-onnx, which the Dockerfile downloads. Only rerun for a new model;
the free Cloud Build machine runs out of memory doing this. Needs torch, onnx, onnxscript, onnxruntime."""
from pathlib import Path

import torch
from onnxruntime.transformers.optimizer import optimize_model
from transformers import AutoModelForSequenceClassification, AutoTokenizer

MODEL = "joeddav/xlm-roberta-large-xnli"
out = Path("onnx")
out.mkdir(exist_ok=True)
tok = AutoTokenizer.from_pretrained(MODEL)
model = AutoModelForSequenceClassification.from_pretrained(MODEL).eval()
enc = tok(["a question"], ["a phrasing"], return_tensors="pt")
torch.onnx.export(model, (enc["input_ids"], enc["attention_mask"]), str(out / "ce.onnx"), dynamo=False, opset_version=17,
                  input_names=["input_ids", "attention_mask"], output_names=["logits"],
                  dynamic_axes={"input_ids": {0: "b", 1: "t"}, "attention_mask": {0: "b", 1: "t"}, "logits": {0: "b"}})
optimize_model(str(out / "ce.onnx"), model_type="bert", num_heads=16, hidden_size=1024).save_model_to_file(
    str(out / "ce_fused.onnx"), use_external_data_format=True)
for f in out.glob("ce.onnx*"):  # keep only the fused model
    f.unlink()
for f in out.iterdir():
    if f.name not in ("ce_fused.onnx", "ce_fused.onnx.data"):
        f.unlink()
