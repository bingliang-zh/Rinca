# ComfyUI service

This service runs the native ComfyUI runtime for shared video and image
workflows on GPU 0. The model store is kept outside `Services` so the
Services backup does not include multi-gigabyte model files:

```text
/home/bl/comfyui-models/
├── checkpoints/
├── diffusion_models/
├── loras/
├── text_encoders/
└── vae/
```

The container mounts that directory read-write at `/opt/ComfyUI/models`, which
allows the authenticated Hub model-management flow to download and delete
models. Runtime data and custom-node state remain under
`/home/bl/Services/comfyui/data`.

The image enables `--multi-user`, `--enable-manager`, `--use-sage-attention`,
and `--enable-dynamic-vram`. It does not use `--lowvram` or `--cpu-vae`.

```bash
docker compose build
docker compose up -d
docker compose ps
docker compose logs --tail=100
```
