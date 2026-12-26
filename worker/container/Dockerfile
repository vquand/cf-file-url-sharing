FROM python:3.13-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
# deno solves YouTube's JavaScript challenge. curl-cffi makes requests look like a browser, which TikTok checks.
RUN pip install --no-cache-dir "yt-dlp[default,deno,curl-cffi]"
# The Worker runs every command through exec(); the main process only keeps the container up.
CMD ["sleep", "infinity"]
