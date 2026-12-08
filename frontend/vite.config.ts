import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { cesiumEngine } from "vite-plugin-cesium-engine";
import type { IncomingMessage } from "node:http";
import path, { resolve } from "path";
import { existsSync, realpathSync } from "fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import {
  windVisualizationSettingsSchema,
  type WindVisualizationSettings,
} from "./src/lib/wind-visualization-settings";

const cesiumEngineAlias = resolve(
  realpathSync(resolve(__dirname, "node_modules/cesium")),
  "../@cesium/engine",
);
const SNAPSHOT_ROUTE = "/__mwn/wind-settings-snapshots";
const SNAPSHOT_DIRECTORY = resolve(
  __dirname,
  "wind-visualization-snapshots",
);
const LAST_ORDINAL_FILE = resolve(SNAPSHOT_DIRECTORY, ".last-ordinal");
const MAX_SNAPSHOT_BYTES = 64 * 1024;

export default defineConfig(({ mode }) => {
  if (mode === "demo") {
    const demoFiles = ["forecast.json", "output.json", "files/provenance.json",
      "wind-0.json", "wind-1.json", "wind-2.json",
      "terrain/metadata.json", "terrain/height.i16", "terrain/relief.jpg"];
    for (const filename of demoFiles) {
      if (!existsSync(resolve(__dirname, "demo/berthoud-pass", filename))) {
        throw new Error(`Missing demo file ${filename}. Restore the complete forecast and terrain bundle.`);
      }
    }
    // The static demo only uses packaged assets and needs no VITE_* build credentials.
    return { ...config, envPrefix: [] };
  }
  return config;
});

const config = {
  plugins: [
    react(),
    tailwindcss(),
    cesiumEngine(),
    windSettingsSnapshotPlugin(),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@cesium/engine": cesiumEngineAlias,
    },
    dedupe: ["cesium", "@cesium/engine", "@cesium/widgets"],
  },
  server: {
    proxy: {
      "/api": {
        target: "http://localhost:8000",
        rewrite: (path: string) => path.replace(/^\/api/, ""),
      },
    },
  },
};

function windSettingsSnapshotPlugin(): Plugin {
  let captureQueue = Promise.resolve();

  return {
    name: "wind-settings-snapshots",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(SNAPSHOT_ROUTE, async (request, response) => {
        if (request.method !== "POST") {
          response.statusCode = 405;
          response.end("Method not allowed");
          return;
        }

        try {
          const settings = await readSettingsRequest(request);
          let filename = "";
          captureQueue = captureQueue
            .catch(() => undefined)
            .then(async () => {
              filename = await writeSettingsSnapshot(settings);
            });
          await captureQueue;

          response.statusCode = 201;
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({ filename }));
        } catch (error) {
          const statusCode =
            error instanceof SnapshotRequestError ? error.statusCode : 500;
          response.statusCode = statusCode;
          response.end(
            error instanceof Error ? error.message : "Snapshot capture failed",
          );
        }
      });
    },
  };
}

async function readSettingsRequest(
  request: IncomingMessage,
): Promise<WindVisualizationSettings> {
  let body = "";

  for await (const chunk of request) {
    body += chunk.toString();
    if (Buffer.byteLength(body) > MAX_SNAPSHOT_BYTES) {
      throw new SnapshotRequestError(413, "Snapshot is too large");
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new SnapshotRequestError(400, "Snapshot must be valid JSON");
  }

  const result = windVisualizationSettingsSchema.safeParse(parsed);
  if (!result.success) {
    throw new SnapshotRequestError(
      400,
      "Snapshot must match the version 1 visualization settings schema",
    );
  }
  return result.data;
}

async function writeSettingsSnapshot(
  settings: WindVisualizationSettings,
): Promise<string> {
  await mkdir(SNAPSHOT_DIRECTORY, { recursive: true });

  const entries = await readdir(SNAPSHOT_DIRECTORY);
  const highestExistingOrdinal = entries.reduce((highest, filename) => {
    const match = /^(\d+)\.json$/.exec(filename);
    return match ? Math.max(highest, Number(match[1])) : highest;
  }, 0);
  const lastOrdinal = await readLastOrdinal();
  const nextOrdinal = Math.max(highestExistingOrdinal, lastOrdinal) + 1;
  const filename = `${String(nextOrdinal).padStart(4, "0")}.json`;
  const snapshotPath = resolve(SNAPSHOT_DIRECTORY, filename);

  await writeFile(
    snapshotPath,
    `${JSON.stringify(settings, null, 2)}\n`,
    { flag: "wx" },
  );
  await writeFile(LAST_ORDINAL_FILE, `${nextOrdinal}\n`);
  return filename;
}

async function readLastOrdinal(): Promise<number> {
  try {
    const value = Number.parseInt(await readFile(LAST_ORDINAL_FILE, "utf8"), 10);
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

class SnapshotRequestError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}
