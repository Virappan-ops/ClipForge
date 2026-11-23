FROM node:24.22.1-trixie-slim@sha256:c8c4a7483bb04544293c82a3eecc3081c37ff5dfedcaf819d60e6e4aaad35b12

RUN --mount=type=bind,source=ca-certificates-bootstrap.deb,target=/tmp/ca-certificates-bootstrap.deb \
    set -eu; \
    printf '%s\n' \
      'c10585ac22c7f617a73d394eea29ba71d0356f350ae973b19043d1b017f80f54  /tmp/ca-certificates-bootstrap.deb' \
      | sha256sum -c -; \
    packages="$(mktemp -d)"; \
    chmod 1777 "$packages"; \
    dpkg-deb -x /tmp/ca-certificates-bootstrap.deb "$packages/bootstrap"; \
    find "$packages/bootstrap/usr/share/ca-certificates" -type f -name '*.crt' -exec cat '{}' + > "$packages/debian-ca.pem"; \
    test -s "$packages/debian-ca.pem"; \
    ca_info="Acquire::https::CAInfo=$packages/debian-ca.pem"; \
    rm -f /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; \
    printf '%s\n' \
      'deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg check-valid-until=no] https://snapshot.debian.org/archive/debian/20261121T225354Z/ trixie main' \
      'deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg check-valid-until=no] https://snapshot.debian.org/archive/debian-security/20261121T224301Z/ trixie-security main' \
      > /etc/apt/sources.list.d/t20-snapshot.list; \
    apt-get -o "$ca_info" -o Acquire::Languages=none update --error-on=any; \
    cd "$packages"; \
    apt-get -o "$ca_info" download 'ffmpeg=7:7.1.5-0+deb13u1' 'ca-certificates=20250419+deb13u1' 'iproute2=6.15.0-1'; \
    mv ./ffmpeg_*_amd64.deb ./ffmpeg.deb; \
    mv ./ca-certificates_*_all.deb ./ca-certificates.deb; \
    mv ./iproute2_*_amd64.deb ./iproute2.deb; \
    printf '%s\n' \
      '8669bc77e55393c14e0dd257ba9a916007cb6da0e1074c9b5e1d53812024f2af  ffmpeg.deb' \
      'c10585ac22c7f617a73d394eea29ba71d0356f350ae973b19043d1b017f80f54  ca-certificates.deb' \
      '7b2dcade4a83ded723fcab21c5a53c47f29352c9c5e1661a089a1e481b3fb48a  iproute2.deb' \
      | sha256sum -c -; \
    DEBIAN_FRONTEND=noninteractive apt-get -o "$ca_info" install -y --no-install-recommends ./ffmpeg.deb ./ca-certificates.deb ./iproute2.deb; \
    cd /; \
    rm -rf "$packages" /var/lib/apt/lists/*; \
    rm -f /etc/apt/sources.list.d/t20-snapshot.list; \
    install -d -o 1000 -g 1000 /stage

COPY --chmod=0555 yt-dlp_linux /usr/local/bin/yt-dlp
RUN printf '%s\n' \
      '767ba9dce7052aa196f8b12652f433d76de128ba168966fa84b6394d5e6c6795  /usr/local/bin/yt-dlp' \
      | sha256sum -c -

USER 1000:1000
WORKDIR /stage
