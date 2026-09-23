FROM python:3.12-slim
# 3.12 on purpose: the SIP/RTP layer uses the stdlib audioop G.711 codecs,
# which Python 3.13 removed.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tzdata \
    && rm -rf /var/lib/apt/lists/*
ENV TZ=Asia/Kolkata PYTHONUNBUFFERED=1 PYTHONWARNINGS=ignore::DeprecationWarning
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# Pipecat's sentence splitter needs NLTK's punkt_tab data and otherwise
# downloads it on the first bot turn of every process — measured at 43 s here,
# long enough to time out the call pipeline. Bake it into the image.
RUN python -c "import nltk; nltk.download('punkt_tab', download_dir='/usr/local/share/nltk_data', quiet=True)"
COPY *.py ./
CMD ["python", "main.py"]
