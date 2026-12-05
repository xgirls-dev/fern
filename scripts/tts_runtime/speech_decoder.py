"""Remove right padding baked into Fern's original OpenVINO Speech exports."""

from hashlib import sha256
from pathlib import Path

from openvino import Model
from openvino.opset13 import constant
import numpy as np


# The five legacy catalog entries share one decoder and have four XML variants.
# Keep unknown and newly exported files on the existing decoder path.
LEGACY_DECODER_XML_SHA256 = {
    "9157b76e07d0de133e499a33f913cbf1641d6bf169e075a14e5e9d7909ca9608",
    "7edd31f8eeff5fa8c1dab5c38a57d45f65fa762e63fcc2267f1a5c0b21e816ce",
    "b3226621789f4469fdfd534dc7159999ef261cb356e7da7b6d283ea653a5c178",
    "c173ed3cdebeb5bcf2ef8fd6ac817a096aa4dce19df78a9e9340a261d6562863",
}


def remove_legacy_trace_padding(graph: Model, path: Path) -> bool:
    if sha256(path.read_bytes()).hexdigest() not in LEGACY_DECODER_XML_SHA256:
        return False
    pads = [node for node in graph.get_ops() if node.get_type_name() == "Pad"]
    if len(pads) != 29 or any(not pad.get_friendly_name().startswith("__module.decoder.") for pad in pads):
        return False

    # The exact graphs above feed these pads into stride-one convolutions.
    # Left padding is causal context. Right padding restores a traced width.
    zeros = constant(np.zeros(3, dtype=np.int64))
    for pad in pads:
        pad.input(2).replace_source_output(zeros.output(0))
    graph.validate_nodes_and_infer_types()
    return True
