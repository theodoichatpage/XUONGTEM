import os
import sys
from pathlib import Path

root = Path(os.environ["SUPERSVG_ROOT"]).resolve()
sys.path.insert(0, str(root))

import inference
import pydiffvg
import torch

decode = inference.decode_by_id_map
refine = inference.global_slic_refine_once
tune = inference.fine_tune

def draw(*args, **kwargs):
    print("xuongtem:drawing", flush=True)
    return decode(*args, **kwargs)

def refine_paths(*args, **kwargs):
    print("xuongtem:refining", flush=True)
    return refine(*args, **kwargs)

def optimize(*args, **kwargs):
    print("xuongtem:optimizing", flush=True)
    return tune(*args, **kwargs)

inference.decode_by_id_map = draw
inference.global_slic_refine_once = refine_paths
inference.fine_tune = optimize
pydiffvg.set_device(torch.device("cpu"))
inference.main(inference.get_args_parser().parse_args())
