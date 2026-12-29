# Standalone solver for the web app.
# docker build --platform linux/amd64 -t mountain-windninja:4.0.0 ./solver
FROM ubuntu:22.04

SHELL ["/bin/bash", "-o", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive \
    OMPI_ALLOW_RUN_AS_ROOT=1 \
    OMPI_ALLOW_RUN_AS_ROOT_CONFIRM=1 \
    MWN_OPENFOAM_BASHRC=/opt/openfoam11/etc/bashrc

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates cmake curl gdal-bin git gnupg \
    libboost-date-time-dev libboost-program-options-dev libboost-test-dev \
    libgdal-dev libhwloc-dev libnetcdf-dev libshp-dev pkg-config \
    && rm -rf /var/lib/apt/lists/*

# The package URL redirects to HTTP. Use the HTTPS mirror and verify the
# download against the checksum from OpenFOAM's signed package index.
RUN curl -fsSL https://dl.openfoam.org/gpg.key | gpg --dearmor -o /usr/share/keyrings/openfoam.gpg && \
    echo 'deb [signed-by=/usr/share/keyrings/openfoam.gpg] https://dl.openfoam.org/ubuntu jammy main' \
        > /etc/apt/sources.list.d/openfoam.list && \
    apt-get update && \
    package=$(apt-cache show openfoam11=20240612) && \
    filename=$(awk '/^Filename:/ {print $2}' <<< "$package") && \
    checksum=$(awk '/^SHA256:/ {print $2}' <<< "$package") && \
    curl -fsSL --proto '=https' --retry 3 "https://downloads.sourceforge.net/project/foam/foam/ubuntu/$filename" -o /tmp/openfoam11.deb && \
    echo "$checksum  /tmp/openfoam11.deb" | sha256sum -c - && \
    apt-get install -y --no-install-recommends /tmp/openfoam11.deb && \
    rm -rf /tmp/openfoam11.deb /var/lib/apt/lists/*

# Verify the 4.0.0 tag before compiling the Linux CLI and LANDFIRE downloader.
WORKDIR /opt/src/windninja
RUN git clone --depth 1 --branch 4.0.0 https://github.com/firelab/windninja.git . && \
    test "$(git rev-parse HEAD)" = f1ec520882ae50a08e5a3b251311aa7314e12443

RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DNINJA_GUI=OFF -DNINJA_CLI=ON \
        -DNINJAFOAM=ON -DBUILD_FETCH_DEM=ON -DWITH_LCP_CLIENT=ON \
        -DDISABLE_THREDDS_UPDATE=ON -DPHONE_HOME_QUERIES=OFF && \
    cmake --build build --parallel 4 && cmake --install build && ldconfig

# OpenFOAM builds its boundary conditions and initialization utility with wmake.
RUN source "$MWN_OPENFOAM_BASHRC" && \
    cd src/ninjafoam/11 && wmake libso && cd utility/applyInit && wmake && \
    install -m 644 "$FOAM_USER_LIBBIN/libWindNinja.so" "$FOAM_LIBBIN/" && \
    install "$FOAM_USER_APPBIN/applyInit" "$FOAM_APPBIN/" && \
    command -v fetch_dem && command -v gdalsrsinfo && WindNinja_cli --version

WORKDIR /data
