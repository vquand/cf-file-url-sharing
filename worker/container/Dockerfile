FROM python:3.13-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
# deno solves YouTube's JavaScript challenge.
RUN pip install --no-cache-dir "yt-dlp[default,deno]"
# The Worker runs every command through exec(); the main process only keeps the container up.
CMD ["sleep", "infinity"]
