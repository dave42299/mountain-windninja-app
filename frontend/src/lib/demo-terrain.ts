import {
  CustomHeightmapTerrainProvider,
  GeographicTilingScheme,
  Math as CesiumMath,
  Rectangle,
  SingleTileImageryProvider,
} from "cesium";

const terrainPath = "/demo/berthoud-pass/terrain";
const tileWidth = 33;

interface TerrainMetadata {
  width: number;
  height: number;
  west: number;
  south: number;
  east: number;
  north: number;
  attribution: string;
}

export interface DemoMapSources {
  terrain: CustomHeightmapTerrainProvider;
  imagery: SingleTileImageryProvider;
  rectangle: Rectangle;
  elevationAt: (longitude: number, latitude: number) => number;
}

let loading: Promise<DemoMapSources> | undefined;

export function loadDemoMap(): Promise<DemoMapSources> {
  loading ??= loadSources().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

async function loadSources(): Promise<DemoMapSources> {
  const [metadataResponse, heightsResponse] = await Promise.all([
    fetch(`${terrainPath}/metadata.json`),
    fetch(`${terrainPath}/height.i16`),
  ]);
  if (!metadataResponse.ok || !heightsResponse.ok) {
    throw new Error("Could not fetch the Berthoud Pass elevation grid.");
  }
  const metadata: TerrainMetadata = await metadataResponse.json();
  const { width, height, west, south, east, north } = metadata;
  const buffer = await heightsResponse.arrayBuffer();
  if (width !== 513 || height !== 513 || buffer.byteLength !== width * height * 2 ||
      ![west, south, east, north].every(Number.isFinite) ||
      !(west < east && south < north)) {
    throw new Error("Invalid Berthoud Pass elevation grid.");
  }

  const samples = new DataView(buffer);
  const rectangle = Rectangle.fromDegrees(west, south, east, north);
  const imagery = await SingleTileImageryProvider.fromUrl(`${terrainPath}/relief.jpg`, {
    rectangle,
    credit: metadata.attribution,
  });
  function elevationAt(longitude: number, latitude: number): number {
    const x = CesiumMath.clamp((longitude - west) / (east - west), 0, 1) * (width - 1);
    const y = CesiumMath.clamp((north - latitude) / (north - south), 0, 1) * (height - 1);
    const left = Math.min(Math.floor(x), width - 2);
    const top = Math.min(Math.floor(y), height - 2);
    const index = (top * width + left) * 2;
    const below = index + width * 2;
    const topHeight = CesiumMath.lerp(samples.getInt16(index, true), samples.getInt16(index + 2, true), x - left);
    const bottomHeight = CesiumMath.lerp(samples.getInt16(below, true), samples.getInt16(below + 2, true), x - left);
    return CesiumMath.lerp(topHeight, bottomHeight, y - top);
  }

  const tilingScheme = new GeographicTilingScheme();
  const terrain = new CustomHeightmapTerrainProvider({
    tilingScheme,
    width: tileWidth,
    height: tileWidth,
    credit: metadata.attribution,
    callback(x, y, level) {
      const tile = tilingScheme.tileXYToNativeRectangle(x, y, level);
      const heights = new Float32Array(tileWidth * tileWidth);
      for (let row = 0; row < tileWidth; row++) {
        const latitude = CesiumMath.lerp(tile.north, tile.south, row / (tileWidth - 1));
        for (let col = 0; col < tileWidth; col++) {
          const longitude = CesiumMath.lerp(tile.west, tile.east, col / (tileWidth - 1));
          heights[row * tileWidth + col] = elevationAt(longitude, latitude);
        }
      }
      return heights;
    },
  });
  return { terrain, imagery, rectangle, elevationAt };
}
