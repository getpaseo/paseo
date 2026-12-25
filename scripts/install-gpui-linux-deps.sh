#!/usr/bin/env bash
# The system packages needed to compile the GPUI host on Ubuntu, for CI runners.
set -euo pipefail

sudo apt-get update
sudo apt-get install -y \
  build-essential \
  clang \
  cmake \
  ninja-build \
  pkg-config \
  libssl-dev \
  libasound2-dev \
  libfontconfig-dev \
  libfreetype-dev \
  libvulkan-dev \
  libwayland-dev \
  libx11-xcb-dev \
  libxcb1-dev \
  libxcb-render0-dev \
  libxcb-shape0-dev \
  libxcb-shm0-dev \
  libxcb-xfixes0-dev \
  libxkbcommon-dev \
  libxkbcommon-x11-dev
