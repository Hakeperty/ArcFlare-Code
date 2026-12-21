"""ArcFlare's generation worker: image (or text) -> 3D mesh, text -> speech, text or image -> video, text -> picture.

Spawned by lib/gen/index.js with one argument, a JSON spec file. Writes one
JSON object per line to stdout -- {"event": "stage" | "info" | "done" | "error"}
-- and nothing else. Everything the pipelines print goes to stderr, where the
Node side keeps only the tail.

Imports are deferred to the branch that needs them: `check` must work, and
say what is missing, in an environment where half of this cannot import.
"""

import json
import os
import sys
import time
import traceback

_REAL_STDOUT = sys.stdout
# Libraries print to stdout freely; anything that is not ours goes to stderr so
# the protocol stream stays parseable.
sys.stdout = sys.stderr


# In resident mode every event carries the job it belongs to.
CURRENT_JOB = None


def emit(event, **kw):
    kw["event"] = event
    if CURRENT_JOB is not None:
        kw["job"] = CURRENT_JOB
    _REAL_STDOUT.write(json.dumps(kw) + "\n")
    _REAL_STDOUT.flush()


# ------------------------------------------------------------- model cache --
#
# Loading is most of the cost: Qwen3-TTS took ~35 s of a 43 s run just to load.
# A resident worker (--serve) keeps the last model, so the second request is
# only synthesis. Exactly one is kept: holding several would quietly fill VRAM
# that the chat model also needs, so a different model evicts the previous one.

_CACHE = {"key": None, "obj": None}


def cached(key, loader):
    if _CACHE["key"] == key and _CACHE["obj"] is not None:
        emit("info", cache="hit", model=str(key))
        return _CACHE["obj"]
    if _CACHE["obj"] is not None:
        _CACHE["obj"] = None
        _CACHE["key"] = None
        free_vram()
    obj = loader()
    _CACHE["key"] = key
    _CACHE["obj"] = obj
    return obj


def unload():
    _CACHE["obj"] = None
    _CACHE["key"] = None
    free_vram()


def stage(name, **kw):
    emit("stage", stage=name, t=round(time.time(), 2), **kw)


# --------------------------------------------------------------------- torch --

def pick_device(want=None):
    import torch
    if want:
        return want
    # ROCm builds answer to torch.cuda too, which is what we want.
    if torch.cuda.is_available():
        return "cuda"
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def torch_info():
    try:
        import torch
    except Exception as e:  # noqa: BLE001 - any import failure is the answer
        return {"torch": None, "error": str(e)}
    info = {"torch": torch.__version__, "device": pick_device()}
    if torch.cuda.is_available():
        info["device_name"] = torch.cuda.get_device_name(0)
        info["hip"] = getattr(torch.version, "hip", None)
        info["cuda"] = torch.version.cuda
        free, total = torch.cuda.mem_get_info()
        info["vram_free_gb"] = round(free / 1e9, 1)
        info["vram_total_gb"] = round(total / 1e9, 1)
    return info


# --------------------------------------------------------------------- check --

FAMILY_IMPORTS = {
    "abliterate": ["torch", "transformers"],
    "hunyuan3d-2": ["hy3dgen.shapegen"],
    "hunyuan3d-2.1": ["hy3dshape.pipelines"],
    "triposr": ["tsr.system"],
    "qwen3-tts": ["qwen_tts", "soundfile"],
    "kokoro": ["kokoro", "soundfile"],
    "chatterbox": ["chatterbox.tts"],
    "voxcpm": ["voxcpm", "soundfile"],
    "outetts": ["outetts"],
    "whisper": ["transformers", "librosa", "soundfile"],
    "wan-ti2v": ["diffusers", "cv2"],
    "cogvideox": ["diffusers", "cv2"],
    "flux": ["diffusers"],
}


def do_check(spec):
    info = torch_info()
    problems = []
    if not info.get("torch"):
        problems.append("torch is not installed: " + info.get("error", ""))
    family = spec.get("family")
    if info.get("torch") and info.get("device") == "cpu":
        problems.append("torch sees no GPU -- " + ("Whisper needs one, so its weights were not downloaded" if family == "whisper"
                        else "generation will run on the CPU and take many minutes"))
    imports = {}
    for mod in FAMILY_IMPORTS.get(family, []):
        try:
            __import__(mod)
            imports[mod] = "ok"
        except Exception as e:  # noqa: BLE001
            imports[mod] = f"{type(e).__name__}: {e}"
            problems.append(f"cannot import {mod}: {type(e).__name__}: {e}")
    emit("done", python=sys.executable, version=sys.version.split()[0],
         imports=imports, problems=problems, **info)


# ------------------------------------------------------------------- helpers --

def load_image(spec):
    from PIL import Image
    if spec.get("image"):
        stage("image", source=spec["image"])
        return Image.open(spec["image"])
    stage("text-to-image", prompt=spec["prompt"])
    # Hunyuan3D-2's own text-to-image front end. Heavy, but it is the one the
    # shape model was trained alongside, and it is tuned for a single centred
    # object on a plain background -- the image a mesh can be made from.
    from hy3dgen.text2image import HunyuanDiTPipeline
    t2i = HunyuanDiTPipeline("Tencent-Hunyuan/HunyuanDiT-v1.1-Diffusers-Distilled")
    img = t2i(spec["prompt"])
    del t2i
    free_vram()
    return img


def free_vram():
    try:
        import gc
        import torch
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:  # noqa: BLE001
        pass


def needs_matting(image):
    """A photo with an opaque background needs matting; a cut-out does not."""
    if image.mode != "RGBA":
        return True
    alpha = image.getchannel("A")
    lo, _ = alpha.getextrema()
    return lo == 255


def finish(mesh, spec, **extra):
    out = spec["out"]
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    stage("export", file=out)
    mesh.export(out)
    faces = getattr(mesh, "faces", None)
    verts = getattr(mesh, "vertices", None)
    emit("done", file=out,
         faces=int(len(faces)) if faces is not None else None,
         vertices=int(len(verts)) if verts is not None else None,
         **extra)


# ----------------------------------------------------------------- hunyuan --

def gen_hunyuan(spec, device):
    import torch
    family = spec["family"]
    if family == "hunyuan3d-2.1":
        from hy3dshape.pipelines import Hunyuan3DDiTFlowMatchingPipeline
        from hy3dshape.rembg import BackgroundRemover
        try:
            from hy3dshape.postprocessors import FloaterRemover, DegenerateFaceRemover, FaceReducer
        except Exception:  # noqa: BLE001 - layout moved between releases
            FloaterRemover = DegenerateFaceRemover = FaceReducer = None
    else:
        from hy3dgen.shapegen import (Hunyuan3DDiTFlowMatchingPipeline, FloaterRemover,
                                      DegenerateFaceRemover, FaceReducer)
        from hy3dgen.rembg import BackgroundRemover

    image = load_image(spec)
    if spec.get("removeBackground", True) and needs_matting(image):
        stage("remove-background")
        image = BackgroundRemover()(image.convert("RGB"))
    elif image.mode != "RGBA":
        image = image.convert("RGBA")

    stage("load-model", repo=spec["hf"], subfolder=spec.get("subfolder"))

    def load():
        kwargs = {"subfolder": spec["subfolder"], "use_safetensors": True, "device": device}
        if family == "hunyuan3d-2.1":
            p = Hunyuan3DDiTFlowMatchingPipeline.from_pretrained(spec["hf"], **kwargs)
        else:
            try:
                p = Hunyuan3DDiTFlowMatchingPipeline.from_pretrained(spec["hf"], variant="fp16", **kwargs)
            except Exception:  # noqa: BLE001 - not every subfolder ships an fp16 variant
                p = Hunyuan3DDiTFlowMatchingPipeline.from_pretrained(spec["hf"], **kwargs)
        if spec.get("turbo") and hasattr(p, "enable_flashvdm"):
            p.enable_flashvdm()
        return p

    pipe = cached(("hunyuan", spec["hf"], spec.get("subfolder"), device), load)

    stage("shape", steps=spec["steps"], octree=spec["octree"])
    gen = torch.Generator(device="cpu").manual_seed(int(spec["seed"]))
    t0 = time.time()
    mesh = pipe(image=image, num_inference_steps=int(spec["steps"]),
                octree_resolution=int(spec["octree"]), num_chunks=20000,
                generator=gen, output_type="trimesh")[0]
    shape_s = round(time.time() - t0, 1)

    stage("cleanup")
    if FloaterRemover:
        mesh = FloaterRemover()(mesh)
        mesh = DegenerateFaceRemover()(mesh)
        if spec.get("faces"):
            mesh = FaceReducer()(mesh, max_facenum=int(spec["faces"]))

    if spec.get("texture"):
        # The paint model needs the room: drop the shape model, cached or not.
        del pipe
        unload()
        stage("texture")
        from hy3dgen.texgen import Hunyuan3DPaintPipeline
        paint = Hunyuan3DPaintPipeline.from_pretrained("tencent/Hunyuan3D-2")
        mesh = paint(mesh, image=image)

    finish(mesh, spec, shape_seconds=shape_s, device=device)


# ----------------------------------------------------------------- triposr --

def gen_triposr(spec, device):
    import numpy as np
    import torch
    from PIL import Image
    from tsr.system import TSR
    from tsr.utils import remove_background, resize_foreground

    image = load_image(spec)
    if spec.get("removeBackground", True) and needs_matting(image):
        stage("remove-background")
        import rembg
        image = remove_background(image.convert("RGB"), rembg.new_session())
    image = resize_foreground(image.convert("RGBA"), 0.85)
    # TripoSR wants RGB on mid-grey, not alpha.
    arr = np.array(image).astype(np.float32) / 255.0
    arr = arr[:, :, :3] * arr[:, :, 3:4] + (1 - arr[:, :, 3:4]) * 0.5
    image = Image.fromarray((arr * 255.0).astype(np.uint8))

    stage("load-model", repo=spec["hf"])

    def load():
        m = TSR.from_pretrained(spec["hf"], config_name="config.yaml", weight_name="model.ckpt")
        m.renderer.set_chunk_size(8192)
        m.to(device)
        return m

    model = cached(("triposr", spec["hf"], device), load)

    stage("shape", resolution=spec["octree"])
    t0 = time.time()
    with torch.no_grad():
        codes = model([image], device=device)
    try:
        meshes = model.extract_mesh(codes, True, resolution=int(spec["octree"]))
    except TypeError:  # older TSR without the vertex-colour flag
        meshes = model.extract_mesh(codes, resolution=int(spec["octree"]))
    finish(meshes[0], spec, shape_seconds=round(time.time() - t0, 1), device=device)


# ----------------------------------------------------------------------- tts --
#
# Each branch follows its model card's own minimal example, and ends in
# finish_audio(), which measures what was actually written. Models disagree on
# what they return (numpy, a torch tensor, a list of chunks), so to_numpy()
# normalises before anything is measured or saved.

def to_numpy(audio):
    import numpy as np
    if hasattr(audio, "detach"):
        audio = audio.detach().float().cpu().numpy()
    audio = np.asarray(audio, dtype="float32")
    # (1, n) or (n, 1) mono → (n,)
    return audio.squeeze()


def finish_audio(out, **extra):
    import soundfile as sf
    info = sf.info(out)
    if info.frames == 0:
        raise RuntimeError("the model produced no audio")
    emit("done", file=out, seconds=round(info.frames / info.samplerate, 2),
         sample_rate=info.samplerate, **extra)


# Qwen3-TTS takes language names; accept the short codes people type.
QWEN_LANGS = {"en": "English", "zh": "Chinese", "ja": "Japanese", "ko": "Korean", "de": "German",
              "fr": "French", "ru": "Russian", "pt": "Portuguese", "es": "Spanish", "it": "Italian"}


def tts_qwen3(spec, device):
    import torch
    import soundfile as sf
    from qwen_tts import Qwen3TTSModel

    stage("load-model", repo=spec["hf"])
    gpu = device.startswith("cuda")
    kwargs = {"device_map": "cuda:0" if gpu else device,
              "dtype": torch.bfloat16 if gpu else torch.float32}
    # flash-attn is optional and rarely installed (never on Windows); sdpa is
    # torch's own attention and needs nothing extra.
    def load():
        try:
            return Qwen3TTSModel.from_pretrained(spec["hf"], attn_implementation="sdpa", **kwargs)
        except TypeError:
            return Qwen3TTSModel.from_pretrained(spec["hf"], **kwargs)

    model = cached(("qwen3-tts", spec["hf"], device), load)

    lang = spec.get("lang") or "Auto"
    lang = QWEN_LANGS.get(lang.lower(), lang)
    stage("synthesize", language=lang)
    if spec.get("ref"):
        wavs, sr = model.generate_voice_clone(text=spec["text"], language=lang,
                                              ref_audio=spec["ref"], ref_text=spec.get("refText") or "")
    elif "VoiceDesign" in spec["hf"]:
        # The VoiceDesign model has no preset speakers: the description is the voice.
        wavs, sr = model.generate_voice_design(text=spec["text"], language=lang, instruct=spec["instruct"])
        sf.write(spec["out"], to_numpy(wavs[0]), sr)
        return finish_audio(spec["out"], device=device, voice="designed")
    else:
        speakers = list(model.get_supported_speakers() or [])
        speaker = spec.get("voice") or (speakers[0] if speakers else None)
        if spec.get("voice") and speakers and spec["voice"] not in speakers:
            raise ValueError(f"no voice {spec['voice']!r}; this model has: {', '.join(speakers)}")
        kw = {"text": spec["text"], "language": lang, "speaker": speaker}
        if spec.get("instruct"):
            kw["instruct"] = spec["instruct"]
        wavs, sr = model.generate_custom_voice(**kw)
    sf.write(spec["out"], to_numpy(wavs[0]), sr)
    finish_audio(spec["out"], device=device, voice=spec.get("voice") or "default")


def tts_kokoro(spec, device):
    import numpy as np
    import soundfile as sf
    from kokoro import KPipeline

    voice = spec.get("voice") or "af_heart"
    # Kokoro voice names start with their language code: af_* is American
    # English, bf_* British, jf_* Japanese and so on.
    lang = spec.get("lang") or voice[0]
    stage("load-model", repo=spec["hf"])

    def load():
        try:
            return KPipeline(lang_code=lang, device=device)
        except TypeError:
            return KPipeline(lang_code=lang)

    pipe = cached(("kokoro", lang, device), load)
    stage("synthesize", voice=voice)
    parts = [to_numpy(audio) for _, _, audio in pipe(spec["text"], voice=voice, speed=spec.get("speed") or 1)]
    if not parts:
        raise RuntimeError("Kokoro produced no audio for this text")
    sf.write(spec["out"], np.concatenate(parts), 24000)
    finish_audio(spec["out"], device=device, voice=voice)


def tts_chatterbox(spec, device):
    import soundfile as sf

    lang = (spec.get("lang") or "en").lower()
    stage("load-model", repo=spec["hf"])
    if lang != "en":
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS
        model = cached(("chatterbox-mtl", device), lambda: ChatterboxMultilingualTTS.from_pretrained(device=device))
        kw = {"language_id": lang}
    else:
        from chatterbox.tts import ChatterboxTTS
        model = cached(("chatterbox", device), lambda: ChatterboxTTS.from_pretrained(device=device))
        kw = {}
    if spec.get("ref"):
        kw["audio_prompt_path"] = spec["ref"]
    stage("synthesize", language=lang)
    wav = model.generate(spec["text"], **kw)
    sf.write(spec["out"], to_numpy(wav), model.sr)
    finish_audio(spec["out"], device=device, cloned=bool(spec.get("ref")))


def tts_voxcpm(spec, device):
    import soundfile as sf
    from voxcpm import VoxCPM

    stage("load-model", repo=spec["hf"])
    model = cached(("voxcpm", spec["hf"]), lambda: VoxCPM.from_pretrained(spec["hf"], load_denoiser=False))
    stage("synthesize")
    wav = model.generate(text=spec["text"], cfg_value=2.0, inference_timesteps=10)
    sf.write(spec["out"], to_numpy(wav), model.tts_model.sample_rate)
    finish_audio(spec["out"], device=device)


def tts_outetts(spec, device):
    from outetts import Interface, ModelConfig, GenerationConfig, Backend, Models

    stage("load-model", repo=spec["hf"])
    interface = cached(("outetts", spec["hf"]),
                       lambda: Interface(ModelConfig.auto_config(model=Models.VERSION_1_0_SIZE_0_6B, backend=Backend.HF)))
    if spec.get("ref"):
        stage("clone-voice", ref=spec["ref"])
        speaker = interface.create_speaker(spec["ref"])
    else:
        speaker = interface.load_default_speaker(spec.get("voice") or "EN-FEMALE-1-NEUTRAL")
    stage("synthesize")
    output = interface.generate(GenerationConfig(text=spec["text"], speaker=speaker))
    output.save(spec["out"])
    finish_audio(spec["out"], device=device, cloned=bool(spec.get("ref")))


def tts_omnivoice(spec, device):
    # k2-fsa/OmniVoice: one model for cloning (ref_audio), voice design (instruct) and an automatic voice.
    import torch
    import soundfile as sf
    from omnivoice import OmniVoice

    stage("load-model", repo=spec["hf"])
    gpu = device.startswith("cuda")
    dmap = "cuda:0" if gpu else device

    def load():
        return OmniVoice.from_pretrained(spec["hf"], device_map=dmap,
                                         dtype=torch.float16 if gpu else torch.float32)

    model = cached(("omnivoice", spec["hf"], device), load)
    kw = {"text": spec["text"]}
    if spec.get("ref"):
        kw["ref_audio"] = spec["ref"]
        # Without a transcript OmniVoice transcribes the clip itself (Whisper).
        if spec.get("refText"):
            kw["ref_text"] = spec["refText"]
    if spec.get("instruct"):
        kw["instruct"] = spec["instruct"]
    if spec.get("speed") and float(spec["speed"]) != 1:
        kw["speed"] = float(spec["speed"])
    mode = "clone" if spec.get("ref") else "design" if spec.get("instruct") else "auto"
    stage("synthesize", mode=mode)
    audio = model.generate(**kw)
    sf.write(spec["out"], to_numpy(audio[0]), 24000)
    finish_audio(spec["out"], device=device, voice=mode, cloned=bool(spec.get("ref")))


def tts_kitten(spec, device):
    # KittenML/kitten-tts-2: 115 voices, in-context cloning from 5-30 s (no transcript), emotion tags.
    import soundfile as sf
    from kittenml import KittenTTS

    stage("load-model", repo=spec["hf"])
    model = cached(("kitten", spec["hf"]), lambda: KittenTTS(spec["hf"]))
    text = spec["text"]
    kw = {}
    if spec.get("instruct"):
        # One leading [emotion] tag sets the delivery for the whole line.
        text = "[" + spec["instruct"].strip().lower() + "] " + text
        kw["preset"] = "expressive"
    if spec.get("ref"):
        kw["reference"] = spec["ref"]
    else:
        kw["voice"] = spec.get("voice") or "Bruno"
        voices = list(getattr(model, "available_voices", []) or [])
        if voices and kw["voice"] not in voices:
            raise ValueError(f"no voice {kw['voice']!r}; this model has: {', '.join(voices[:40])}, ...")
    lang = (spec.get("lang") or "en").lower()
    if lang not in ("en", "english"):
        kw["normalize"] = False  # the text normaliser is English-tuned
    stage("synthesize", voice=kw.get("voice") or "cloned")
    audio = model.generate(text, **kw)
    sf.write(spec["out"], to_numpy(audio), model.sample_rate)
    finish_audio(spec["out"], device=device, voice=kw.get("voice") or "cloned", cloned=bool(spec.get("ref")))


TTS = {
    "kitten": tts_kitten,
    "omnivoice": tts_omnivoice,
    "qwen3-tts": tts_qwen3,
    "kokoro": tts_kokoro,
    "chatterbox": tts_chatterbox,
    "voxcpm": tts_voxcpm,
    "outetts": tts_outetts,
}


# ------------------------------------------------------------------- video --
#
# diffusers pipelines, each following its model card's own example. Frames come
# back as PIL images (CogVideoX) or one float array in [0, 1] (Wan); finish_video()
# takes either, and measures what was actually written.

# Wan's card recommends this negative prompt.
WAN_NEGATIVE = ("色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，"
                "丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，"
                "杂乱的背景，三条腿，背景人很多，倒着走")


def frame_to_uint8(frame):
    import numpy as np
    a = np.asarray(frame)
    if a.dtype != np.uint8:
        a = (np.clip(a, 0.0, 1.0) * 255.0).round().astype(np.uint8)
    return a


def finish_video(frames, spec, **extra):
    import cv2
    out = spec["out"]
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    stage("export", file=out)
    arr = [frame_to_uint8(f) for f in frames]
    if not arr:
        raise RuntimeError("the model produced no frames")
    h, w = arr[0].shape[:2]
    writer = cv2.VideoWriter(out, cv2.VideoWriter_fourcc(*"mp4v"), spec["fps"], (w, h))
    if not writer.isOpened():
        raise RuntimeError("could not open an mp4 writer for " + out)
    for a in arr:
        writer.write(cv2.cvtColor(a, cv2.COLOR_RGB2BGR))
    writer.release()
    emit("done", file=out, frames=len(arr), fps=spec["fps"], width=int(w), height=int(h),
         seconds=round(len(arr) / spec["fps"], 2), **extra)


def place_pipeline(pipe, device, sequential_below=None):
    """Put a pipeline where it fits. Under 40 GB the parts take turns on the GPU; under `sequential_below` they
    take turns layer by layer, which is the slowest setting and the only one a small card can run."""
    if not device.startswith("cuda"):
        return pipe.to(device)
    import torch
    total = torch.cuda.get_device_properties(0).total_memory / 1e9
    if sequential_below and total < sequential_below:
        pipe.enable_sequential_cpu_offload()
    elif total < 40:
        pipe.enable_model_cpu_offload()
    else:
        pipe.to(device)
    return pipe


def step_progress(steps):
    def cb(pipe, i, t, kwargs):
        stage("denoise", step=i + 1, steps=steps)
        return kwargs
    return cb


def video_wan(spec, device):
    import torch
    from PIL import Image
    from diffusers import AutoencoderKLWan, WanImageToVideoPipeline, WanPipeline

    gpu = device.startswith("cuda")
    image = Image.open(spec["image"]).convert("RGB") if spec.get("image") else None
    width, height = spec["width"], spec["height"]
    # The card allows 1280x704 or 704x1280; a portrait picture gets the portrait size unless one was asked for.
    if image is not None and not spec.get("sizeGiven") and image.height > image.width:
        width, height = height, width

    def load():
        # The card loads the VAE in float32 and the rest in bfloat16.
        vae = AutoencoderKLWan.from_pretrained(spec["hf"], subfolder="vae", torch_dtype=torch.float32)
        cls = WanImageToVideoPipeline if image is not None else WanPipeline
        pipe = cls.from_pretrained(spec["hf"], vae=vae, torch_dtype=torch.bfloat16 if gpu else torch.float32)
        return place_pipeline(pipe, device)

    stage("load-model", repo=spec["hf"])
    pipe = cached(("wan-ti2v", image is not None, spec["hf"], device), load)
    kw = {"prompt": spec.get("prompt") or "", "negative_prompt": WAN_NEGATIVE, "height": height, "width": width,
          "num_frames": spec["frames"], "guidance_scale": spec["guidance"], "num_inference_steps": spec["steps"],
          "generator": torch.Generator("cpu").manual_seed(spec["seed"]),
          "callback_on_step_end": step_progress(spec["steps"])}
    if image is not None:
        kw["image"] = image
    stage("denoise", step=0, steps=spec["steps"])
    frames = pipe(**kw).frames[0]
    finish_video(frames, spec, device=device)


def video_cogvideox(spec, device):
    import torch
    from PIL import Image
    from diffusers import CogVideoXImageToVideoPipeline, CogVideoXPipeline

    gpu = device.startswith("cuda")
    image = Image.open(spec["image"]).convert("RGB") if spec.get("image") else None

    def load():
        cls = CogVideoXImageToVideoPipeline if image is not None else CogVideoXPipeline
        pipe = cls.from_pretrained(spec["hf"], torch_dtype=torch.bfloat16 if gpu else torch.float32)
        # The card's own memory settings: 24 GB or less goes layer by layer, and the VAE decodes in tiles.
        place_pipeline(pipe, device, sequential_below=24)
        pipe.vae.enable_tiling()
        pipe.vae.enable_slicing()
        return pipe

    stage("load-model", repo=spec["hf"])
    pipe = cached(("cogvideox", image is not None, spec["hf"], device), load)
    kw = {"prompt": spec.get("prompt") or "", "num_videos_per_prompt": 1, "num_inference_steps": spec["steps"],
          "num_frames": spec["frames"], "guidance_scale": spec["guidance"],
          "generator": torch.Generator("cpu").manual_seed(spec["seed"]),
          "callback_on_step_end": step_progress(spec["steps"])}
    if image is not None:
        kw["image"] = image
    stage("denoise", step=0, steps=spec["steps"])
    frames = pipe(**kw).frames[0]
    finish_video(frames, spec, device=device)


VIDEO = {
    "wan-ti2v": video_wan,
    "cogvideox": video_cogvideox,
}


# ------------------------------------------------------------------- image --

class Explained(RuntimeError):
    """Already says in plain words what to do, so it is shown without its type or a traceback."""


def need_access(repo):
    """Ask for one small file first: some makers want a Hugging Face login, and diffusers does not say so clearly."""
    from huggingface_hub import hf_hub_download
    try:
        hf_hub_download(repo, "model_index.json")
    except Exception as e:  # noqa: BLE001 - only the refusal is explained here
        if type(e).__name__ != "GatedRepoError":
            raise
        hf = os.path.join(os.path.dirname(sys.executable), "hf")
        raise Explained(f"the maker of this model asks you to sign in first. 1. Open https://huggingface.co/{repo}, log in and "
                           f"accept (this shares your contact details with them). 2. Run: \"{hf}\" auth login. 3. Try again") from None


def image_flux(spec, device):
    import torch
    from diffusers import FluxPipeline

    def load():
        need_access(spec["hf"])
        pipe = FluxPipeline.from_pretrained(spec["hf"], torch_dtype=torch.bfloat16)
        # Its largest part is 23.8 GB and needs room to work in: with less free than that, it goes layer by layer.
        tight = device.startswith("cuda") and torch.cuda.mem_get_info()[0] < 25e9
        place_pipeline(pipe, device, sequential_below=float("inf") if tight else None)
        pipe.vae.enable_tiling()
        return pipe

    stage("load-model", repo=spec["hf"])
    pipe = cached(("flux", spec["hf"], device), load)
    stage("denoise", step=0, steps=spec["steps"])
    # The card's own settings: no guidance, and at most 256 tokens of prompt.
    picture = pipe(prompt=spec["prompt"], height=spec["height"], width=spec["width"], guidance_scale=0.0,
                   num_inference_steps=spec["steps"], max_sequence_length=spec["maxTokens"],
                   generator=torch.Generator("cpu").manual_seed(spec["seed"]),
                   callback_on_step_end=step_progress(spec["steps"])).images[0]
    stage("export", file=spec["out"])
    picture.save(spec["out"])
    emit("done", file=spec["out"], width=picture.width, height=picture.height, device=device)


IMAGE = {
    "flux": image_flux,
}


# ---------------------------------------------------------------------- main --

def run(spec):
    if spec.get("action") == "check":
        return do_check(spec)
    device = pick_device(spec.get("device"))
    emit("info", device=device, python=sys.executable)
    family = spec["family"]
    if spec.get("action") == "tts":
        if family not in TTS:
            raise ValueError(f"unknown speech family {family!r}")
        return TTS[family](spec, device)
    if spec.get("action") == "video":
        if family not in VIDEO:
            raise ValueError(f"unknown video family {family!r}")
        return VIDEO[family](spec, device)
    if spec.get("action") == "image":
        if family not in IMAGE:
            raise ValueError(f"unknown image family {family!r}")
        return IMAGE[family](spec, device)
    if family.startswith("hunyuan"):
        return gen_hunyuan(spec, device)
    if family == "triposr":
        return gen_triposr(spec, device)
    raise ValueError(f"unknown family {family!r}")


def error_message(e):
    if isinstance(e, Explained):
        return str(e)
    msg = f"{type(e).__name__}: {e}"
    if "out of memory" in str(e).lower():
        msg += " -- try a smaller model, a lower --octree (3D), a smaller --size (pictures and video) or fewer --frames (video), or close what else is on the GPU"
    return msg


def serve():
    """Resident mode: one JSON job per stdin line, the model kept between jobs.

    {"id": "j1", "spec": {...}} runs a job; {"id": "x", "cmd": "unload"} frees
    the cached model; end of stdin exits. Every event carries its job id, and a
    failed job reports an error and leaves the worker running.
    """
    global CURRENT_JOB
    emit("ready", python=sys.executable)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            emit("error", message="bad job line")
            continue
        CURRENT_JOB = msg.get("id")
        try:
            if msg.get("cmd") == "unload":
                unload()
                emit("done", unloaded=True)
            else:
                run(msg["spec"])
        except Exception as e:  # noqa: BLE001 - a job failing must not end the worker
            if not isinstance(e, Explained):
                traceback.print_exc()
            emit("error", message=error_message(e))
        finally:
            CURRENT_JOB = None


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--serve":
        return serve()
    with open(sys.argv[1], encoding="utf-8") as f:
        spec = json.load(f)
    return run(spec)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001 - report every failure on the protocol
        if not isinstance(e, Explained):
            traceback.print_exc()
        emit("error", message=error_message(e))
        sys.exit(1)
