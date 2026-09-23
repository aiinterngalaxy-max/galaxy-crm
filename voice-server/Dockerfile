# ── Stage 1: build PJSIP + its Python binding (pjsua2) ─────────────────────
FROM python:3.12-slim AS pjsip
ARG PJ_VER=2.15.1
RUN apt-get update && apt-get install -y --no-install-recommends build-essential swig wget ca-certificates libssl-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN wget -q https://github.com/pjsip/pjproject/archive/refs/tags/${PJ_VER}.tar.gz && tar xzf ${PJ_VER}.tar.gz
WORKDIR /build/pjproject-${PJ_VER}
# No sound card, no video: the call audio is bridged in software.
RUN ./configure CFLAGS="-O2 -fPIC" --prefix=/opt/pjsip --enable-shared --disable-video --disable-sound \
      --disable-opencore-amr --disable-silk --disable-bcg729 --disable-libyuv --disable-libwebrtc \
      --disable-v4l2 --disable-ffmpeg --disable-sdl --disable-openh264 > /dev/null \
    && make dep > /dev/null 2>&1 && make -j"$(nproc)" > /dev/null 2>&1 && make install > /dev/null
ENV LD_LIBRARY_PATH=/opt/pjsip/lib PKG_CONFIG_PATH=/opt/pjsip/lib/pkgconfig
RUN pip install --no-cache-dir setuptools wheel > /dev/null \
    && cd pjsip-apps/src/swig/python && make > /dev/null \
    && pip wheel --no-deps -w /wheels . > /dev/null

# ── Stage 2: runtime ───────────────────────────────────────────────────────
FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends libssl3 ca-certificates tzdata \
    && rm -rf /var/lib/apt/lists/*
COPY --from=pjsip /opt/pjsip/lib /opt/pjsip/lib
COPY --from=pjsip /wheels /wheels
ENV LD_LIBRARY_PATH=/opt/pjsip/lib TZ=Asia/Kolkata PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir /wheels/*.whl -r requirements.txt
# Pipecat's sentence splitter needs NLTK's punkt_tab data and otherwise
# downloads it on the first bot turn of every process — measured at 43 s here,
# long enough to time out the call pipeline. Bake it into the image.
RUN python -c "import nltk; nltk.download('punkt_tab', download_dir='/usr/local/share/nltk_data', quiet=True)"
COPY *.py ./
CMD ["python", "main.py"]
