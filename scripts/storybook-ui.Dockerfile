# The amd64 Playwright 1.56.1 image pins Chromium 141 and the OS/font stack.
FROM mcr.microsoft.com/playwright:v1.56.1-noble@sha256:42f02d323c310069b4d54c94bd91a608966a486c3492c48ae0b1cea747ec5ca2
ENV CI=1 TZ=Asia/Shanghai LANG=C.UTF-8 LC_ALL=C.UTF-8 STORYBOOK_VISUAL_CONTAINER=1 STORYBOOK_ARTIFACT_DIR=/storybook-artifacts
# fonts-ubuntu: the Ubuntu desktop/server UI + mono faces and the fontconfig
# monospace alias (Ubuntu Mono), so the container matches the Ubuntu VM's
# named-family hits. fonts-noto-cjk / fonts-dejavu-core cover CJK and the
# DejaVu tier with real Bold faces; without them fontconfig lands on
# WenQuanYi (Regular only) and Chromium's synthetic bold drifts per session.
# Every font package is pinned to its exact version: an unpinned apt bump
# changes glyph rasterization and silently invalidates the recorded goldens
# (the pixel suite compares within 16 pixels). Bump the pins deliberately,
# together with a regold run on a native amd64 runner.
RUN apt-get update && apt-get install -y --no-install-recommends python3-pil \
        fonts-ubuntu=0.869+git20240321-0ubuntu1 fonts-noto-core=20201225-2 fonts-noto-cjk=1:20230817+repack1-3 \
        fonts-dejavu-core=2.37-8 fonts-liberation=1:2.1.5-3 \
    && rm -rf /var/lib/apt/lists/* \
    && fc-cache -f \
    && corepack enable && corepack prepare pnpm@10.27.0 --activate
# Pixel determinism across heterogeneous runner hosts (spec: pixel suite):
# subpixel-positioned text lets FreeType's fractional advances round per
# host (CPU feature dispatch), which shifts terminal line metrics by a
# pixel per line. Grayscale AA with full hinting forces integer advances
# and integer glyph origins, so the raster no longer depends on the host.
COPY <<'EOF' /etc/fonts/conf.d/99-rinca-pixel-stability.conf
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <match target="font">
    <edit name="rgba" mode="assign"><const>none</const></edit>
    <edit name="antialias" mode="assign"><bool>true</bool></edit>
    <edit name="hinting" mode="assign"><bool>true</bool></edit>
    <edit name="hintstyle" mode="assign"><const>hintfull</const></edit>
    <edit name="lcdfilter" mode="assign"><const>lcddefault</const></edit>
    <edit name="embeddedbitmap" mode="assign"><bool>true</bool></edit>
  </match>
</fontconfig>
EOF
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY proto/package.json proto/
COPY server/package.json server/
COPY e2e/vendor/hub-fleet-gateway-legacy/package.json e2e/vendor/hub-fleet-gateway-legacy/
COPY shared/agent-contract/package.json shared/agent-contract/
COPY web/admin/package.json web/admin/
COPY web/app/package.json web/app/
COPY web/shared/package.json web/shared/
COPY mock/workspace/package.json mock/workspace/
COPY deploy/pi-agent/package.json deploy/pi-agent/
COPY e2e/package.json e2e/
RUN pnpm --filter agent-workspace-mock... --filter @hub/app... --filter @hub/admin... \
    install --frozen-lockfile --ignore-scripts
COPY . .
WORKDIR /workspace/mock/workspace
CMD ["node", "scripts/storybook-ai-test.mjs", "--native-only"]
