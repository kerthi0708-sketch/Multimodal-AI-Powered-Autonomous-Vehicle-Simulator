"""TensorFlow Lite models on CPU (LiteRT), with PetalEdge's input/output quantization rules."""
from __future__ import annotations

import numpy as np


class TFLiteModel:
    def __init__(self, data: bytes, threads: int = 1):
        from ai_edge_litert.interpreter import Interpreter
        self.it = Interpreter(model_content=data, num_threads=threads)
        self.it.allocate_tensors()
        self.inp, self.out = self.it.get_input_details()[0], self.it.get_output_details()[0]
        self.shape = tuple(int(d) for d in self.inp["shape"])
        self.n_out = int(np.prod(self.out["shape"]))

    def run(self, features: np.ndarray) -> np.ndarray:
        x = np.asarray(features, np.float32)
        if x.size != int(np.prod(self.shape)):
            raise ValueError(f"features have {x.size} values but the model takes {self.shape}")
        x, dt = x.reshape(self.shape), np.dtype(self.inp["dtype"])
        if dt in (np.int8, np.uint8):
            scale, zero = self.inp["quantization"]
            lim = np.iinfo(dt)
            x = np.clip(np.round(x / scale + zero), lim.min, lim.max)
        self.it.set_tensor(self.inp["index"], x.astype(dt))
        self.it.invoke()
        y = self.it.get_tensor(self.out["index"]).astype(np.float32).reshape(-1)
        scale, zero = self.out["quantization"]
        return (y - zero) * scale if scale else y


def probabilities(y: np.ndarray) -> np.ndarray:
    """Use a softmax output as it is (an int8 one may sum to 0.996); apply softmax only to raw scores."""
    y, tol = np.asarray(y, np.float32).reshape(-1), max(0.02, 0.005 * len(y))
    if y.min() >= -tol and y.max() <= 1 + tol and abs(float(y.sum()) - 1) <= tol:
        p = np.clip(y, 0, 1)
    else:
        p = np.exp(y - y.max())
    return (p / p.sum()).astype(np.float32)
