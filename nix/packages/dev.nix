{ pkgs, ... }:
with pkgs; [
  opencode
  cmake
  uv     # for python
]
