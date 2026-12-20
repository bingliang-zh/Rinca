FROM nvidia/cuda:12.9.1-cudnn-devel-ubuntu24.04

ARG COMFYUI_COMMIT=6f7cd7fceaaf60d2669b554936394a7412c6fde5
ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONPATH=/opt/ComfyUI/python_overlay

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg git libgl1 libglib2.0-0 python3 python3-pip \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /opt/ComfyUI \
    && git -C /opt/ComfyUI init \
    && git -C /opt/ComfyUI remote add origin https://github.com/Comfy-Org/ComfyUI.git \
    && for attempt in 1 2 3; do \
         git -C /opt/ComfyUI -c http.version=HTTP/1.1 fetch --depth 1 origin "${COMFYUI_COMMIT}" && break; \
         test "$attempt" = 3 && exit 1; \
         sleep $((attempt * 3)); \
       done \
    && git -C /opt/ComfyUI checkout --detach FETCH_HEAD \
    && test "$(git -C /opt/ComfyUI rev-parse HEAD)" = "${COMFYUI_COMMIT}"
WORKDIR /opt/ComfyUI

RUN python3 -m pip install --break-system-packages \
        "torch==2.11.0+cu129" "torchvision==0.26.0+cu129" "torchaudio==2.11.0+cu129" \
        --index-url https://download.pytorch.org/whl/cu129 \
    && python3 -m pip install --break-system-packages -r requirements.txt \
    && python3 -m pip install --break-system-packages -r manager_requirements.txt \
    && python3 -m pip install --break-system-packages sageattention==1.0.6 \
    && python3 -c "import comfyui_manager; print('comfyui-manager ready')"

EXPOSE 8188
USER 1000:1000
ENTRYPOINT ["python3", "main.py"]
CMD ["--listen", "0.0.0.0", "--port", "8188", "--fp16-vae", "--use-sage-attention", "--enable-dynamic-vram", "--disable-auto-launch", "--multi-user", "--enable-manager"]
