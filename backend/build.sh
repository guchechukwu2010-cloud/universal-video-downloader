#!/usr/bin/env bash
# build.sh — Runs on Render during every deploy
set -e

echo "==> Installing Python dependencies..."
pip install --upgrade pip
pip install -r requirements.txt

echo "==> Updating yt-dlp to latest..."
pip install --upgrade yt-dlp

echo "==> Checking ffmpeg..."
if command -v ffmpeg &> /dev/null; then
    ffmpeg -version | head -1
else
    echo "WARNING: ffmpeg not found. Install via Render's apt packages or Docker."
fi

echo "==> Build complete."
