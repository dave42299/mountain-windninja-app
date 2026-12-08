import { useCallback, useEffect, useRef } from "react";
import {
  Cartographic,
  Cartesian3,
  Material,
  PolylineCollection,
  type TerrainProvider,
  type Viewer as CesiumViewer,
} from "cesium";
import type { WindFieldResponse } from "@/api/types";
import {
  buildArrowsFromWindField,
  computeSubsampleStep,
  type ArrowData,
  type GeographicCoordinate,
} from "@/lib/wind-arrows";
import {
  enqueueTerrainSample,
  sampleTerrainPositions,
  terrainHeightsFor,
} from "@/lib/terrain-sample";
import type { ArrowVisualizationSettings } from "@/lib/wind-visualization-settings";
import {
  beginWindDiagnosticRebuild,
  endWindDiagnosticRebuild,
  finishWindDiagnosticPhase,
  getWindDiagnosticObjectId,
  markWindSceneMutation,
  nextWindDiagnosticId,
  recordWindDiagnosticEvent,
  setLatestWindCollection,
  startWindDiagnosticPhase,
  updateWindDiagnosticContext,
} from "@/lib/wind-visualization-diagnostics";

const TERRAIN_SAMPLE_ATTEMPTS = 3;
const TERRAIN_SAMPLE_RETRY_DELAY_MS = 200;
const EMPTY_TERRAIN_SAMPLE_RETRY_DELAY_MS = 500;
const TERRAIN_SAMPLE_DEBOUNCE_MS = 150;

interface TerrainHeightRequest {
  key: string;
  position: Cartographic;
}

interface TerrainSampleAttempt {
  attempt: number;
  requestedPositions: number;
  finiteSampledHeights: number;
  invalidSampledHeights: number;
}

type RebuildArrows = (
  step: number,
  renderSettings: ArrowVisualizationSettings,
  renderHeightAboveGround: number,
  trigger: string,
  canScheduleTerrainRetry?: boolean,
) => Promise<void>;

interface WindArrowOverlayProps {
  viewer: CesiumViewer | null;
  windData: WindFieldResponse | null;
  settings: ArrowVisualizationSettings;
  visible?: boolean;
  heightAboveGround: number;
  mountReason: "initial" | "remount";
}

export default function WindArrowOverlay({
  viewer,
  windData,
  settings,
  visible = true,
  heightAboveGround,
  mountReason,
}: WindArrowOverlayProps) {
  const polylineCollectionRef = useRef<PolylineCollection | null>(null);
  const cameraListenerRef = useRef<(() => void) | null>(null);
  const generationRef = useRef(0);
  const lastRequestedStepRef = useRef(-1);
  const terrainSampleTokenRef = useRef(0);
  const settingsRef = useRef(settings);
  const heightAboveGroundRef = useRef(heightAboveGround);
  const visibleRef = useRef(visible);
  const rebuildArrowsRef = useRef<RebuildArrows>(async () => {});
  const terrainRetryTimerRef = useRef<number | null>(null);
  const previousRenderInputsRef = useRef<{
    viewer: CesiumViewer;
    windData: WindFieldResponse;
    settings: ArrowVisualizationSettings;
    heightAboveGround: number;
  } | null>(null);

  settingsRef.current = settings;
  heightAboveGroundRef.current = heightAboveGround;
  visibleRef.current = visible;

  const invalidatePendingRebuilds = useCallback(() => {
    generationRef.current += 1;
    terrainSampleTokenRef.current += 1;
  }, []);

  const rebuildArrows = useCallback<RebuildArrows>(
    async (
      step,
      renderSettings,
      renderHeightAboveGround,
      trigger,
      canScheduleTerrainRetry = true,
    ) => {
      if (!viewer || !windData) return;

      if (terrainRetryTimerRef.current !== null) {
        window.clearTimeout(terrainRetryTimerRef.current);
        terrainRetryTimerRef.current = null;
      }

      const generation = ++generationRef.current;
      const sampleToken = ++terrainSampleTokenRef.current;
      const rebuildId = nextWindDiagnosticId("rebuild");
      const viewerId = getWindDiagnosticObjectId(viewer, "viewer");
      const totalPhase = startWindDiagnosticPhase("arrows.total-rebuild", {
        rebuildId,
        generation,
        trigger,
      });
      let disposition = "failed";

      lastRequestedStepRef.current = step;
      beginWindDiagnosticRebuild(rebuildId, generation, {
        trigger,
        step,
        viewerId,
        visible: visibleRef.current,
        heightAboveGround: renderHeightAboveGround,
        settings: renderSettings,
        primitiveCountBefore: viewer.scene.primitives.length,
      });

      try {
        const terrainProvider = viewer.terrainProvider;
        const { heights: heightCache, providerChanged } =
          terrainHeightsFor(terrainProvider);
        if (providerChanged) {
          recordWindDiagnosticEvent("arrows.terrain-provider-change", {
            rebuildId,
            generation,
          });
        }

        const isCurrentRebuild = () =>
          generation === generationRef.current &&
          sampleToken === terrainSampleTokenRef.current &&
          !viewer.isDestroyed();

        const geometryPhase = startWindDiagnosticPhase(
          "arrows.geometry",
          { rebuildId, generation },
        );
        const { arrows, stats } = buildArrowsFromWindField(
          windData,
          step,
          renderSettings,
        );
        const samplingSettings = settingsForFullGridStep(renderSettings);
        const samplingArrows =
          samplingSettings === renderSettings
            ? arrows
            : buildArrowsFromWindField(
                windData,
                step,
                samplingSettings,
              ).arrows;
        finishWindDiagnosticPhase(geometryPhase, {
          rebuildId,
          generation,
          step,
          ...stats,
          samplingArrowCount: samplingArrows.length,
        });

        const deduplicationPhase = startWindDiagnosticPhase(
          "arrows.coordinate-deduplication",
          { rebuildId, generation },
        );
        const displayCoordinates = collectAnchorCoordinates(arrows);
        const samplingCoordinates =
          samplingArrows === arrows
            ? displayCoordinates
            : collectAnchorCoordinates(samplingArrows);
        finishWindDiagnosticPhase(deduplicationPhase, {
          rebuildId,
          generation,
          arrowCount: arrows.length,
          uniqueCoordinates: samplingCoordinates.size,
          displayCoordinates: displayCoordinates.size,
        });

        let samplingMisses = missingHeightRequests(
          samplingCoordinates,
          heightCache,
        );
        let cacheHits =
          samplingCoordinates.size - samplingMisses.length;
        const displayMisses = missingHeightRequests(
          displayCoordinates,
          heightCache,
        );
        recordWindDiagnosticEvent("arrows.height-cache", {
          rebuildId,
          generation,
          uniqueCoordinates: samplingCoordinates.size,
          cacheHits,
          cacheMisses: samplingMisses.length,
          displayCacheMisses: displayMisses.length,
          cacheSize: heightCache.size,
        });

        const publishCollection = (
          hits: number,
          misses: number,
          finiteSampled: number,
          invalidSampled: number,
        ): boolean => {
          const unresolvedDisplay = missingHeightRequests(
            displayCoordinates,
            heightCache,
          );
          if (unresolvedDisplay.length > 0) return false;

          const collectionPhase = startWindDiagnosticPhase(
            "arrows.collection-construction",
            { rebuildId, generation },
          );
          const collectionResult = buildPolylineCollection(
            arrows,
            heightCache,
            renderHeightAboveGround + renderSettings.visualLiftM,
            renderSettings.lineWidthPx,
            windData.width,
            windData.height,
          );
          const { collection } = collectionResult;
          const collectionId = getWindDiagnosticObjectId(
            collection,
            "collection",
          );
          finishWindDiagnosticPhase(collectionPhase, {
            rebuildId,
            generation,
            collectionId,
            ...collectionResult.stats,
          });
          collection.show = visibleRef.current;
          const addPhase = startWindDiagnosticPhase(
            "arrows.primitive-add",
            { rebuildId, generation, collectionId },
          );
          viewer.scene.primitives.add(collection);
          finishWindDiagnosticPhase(addPhase, {
            rebuildId,
            generation,
            collectionId,
            primitiveCountAfterAdd: viewer.scene.primitives.length,
          });
          markWindSceneMutation("arrows.collection-added", {
            rebuildId,
            generation,
            collectionId,
            polylineCount: collection.length,
          });

          if (import.meta.env.DEV) {
            const firstPostRenderStartedAt = performance.now();
            const removePostRenderListener =
              viewer.scene.postRender.addEventListener(() => {
                removePostRenderListener();
                recordWindDiagnosticEvent(
                  "arrows.collection-first-post-render",
                  {
                    rebuildId,
                    generation,
                    collectionId,
                    durationMs:
                      performance.now() - firstPostRenderStartedAt,
                    isCurrent:
                      polylineCollectionRef.current === collection,
                  },
                );
              });
          }

          const previousCollection = polylineCollectionRef.current;
          const previousCollectionId = previousCollection
            ? getWindDiagnosticObjectId(previousCollection, "collection")
            : null;
          const primitiveCountBeforeSwap =
            viewer.scene.primitives.length;
          polylineCollectionRef.current = collection;
          setLatestWindCollection(collectionId);

          const removalPhase = startWindDiagnosticPhase(
            "arrows.collection-removal",
            {
              rebuildId,
              generation,
              previousCollectionId,
            },
          );
          const removedPrevious = removeCollection(
            viewer,
            previousCollection,
          );
          finishWindDiagnosticPhase(removalPhase, {
            rebuildId,
            generation,
            previousCollectionId,
            removedPrevious,
            primitiveCountAfterRemoval:
              viewer.scene.primitives.length,
          });

          recordWindDiagnosticEvent("arrows.collection-swap", {
            rebuildId,
            generation,
            collectionId,
            previousCollectionId,
            primitiveCountBeforeSwap,
            primitiveCountAfterSwap: viewer.scene.primitives.length,
            cacheSize: heightCache.size,
          });
          updateWindDiagnosticContext({
            arrowCollection: {
              collectionId,
              generation,
              step,
              selection: stats,
              uniqueCoordinates: samplingCoordinates.size,
              cacheHits: hits,
              cacheMisses: misses,
              finiteSampledHeights: finiteSampled,
              invalidSampledHeights: invalidSampled,
              ...collectionResult.stats,
            },
          });
          return true;
        };

        let published = false;
        const abandonInFlightRebuild = () => {
          if (published) return;
          disposition = viewer.isDestroyed()
            ? "destroyed-viewer"
            : "stale-generation";
          recordWindDiagnosticEvent("arrows.rebuild-discarded", {
            rebuildId,
            generation,
            currentGeneration: generationRef.current,
            reason: disposition,
          });
        };
        if (displayMisses.length === 0) {
          published = publishCollection(cacheHits, samplingMisses.length, 0, 0);
          if (published) disposition = "completed";
        }

        if (samplingMisses.length === 0) return;

        const delayMs =
          trigger === "settings" ? TERRAIN_SAMPLE_DEBOUNCE_MS : 0;
        if (delayMs > 0) {
          recordWindDiagnosticEvent("arrows.terrain-sample-deferred", {
            rebuildId,
            generation,
            delayMs,
            requestedPositions: samplingMisses.length,
          });
          await delay(delayMs);
          if (!isCurrentRebuild()) {
            abandonInFlightRebuild();
            return;
          }
          samplingMisses = missingHeightRequests(
            samplingCoordinates,
            heightCache,
          );
          cacheHits = samplingCoordinates.size - samplingMisses.length;
          if (samplingMisses.length === 0) {
            if (!published) {
              published = publishCollection(cacheHits, 0, 0, 0);
              if (published) disposition = "completed";
            }
            return;
          }
        }

        let finiteSampledHeights = 0;
        let invalidSampledHeights = 0;
        let terrainSampleAttempts = 0;
        const terrainPhase = startWindDiagnosticPhase(
          "arrows.terrain-sampling",
          {
            rebuildId,
            generation,
            requestedPositions: samplingMisses.length,
          },
        );
        try {
          const sampled = await sampleTerrainHeights(
            terrainProvider,
            samplingMisses,
            (key, height) => {
              heightCache.set(key, height);
            },
            () => isCurrentRebuild(),
            (attempt) => {
              recordWindDiagnosticEvent(
                "arrows.terrain-sampling-attempt",
                {
                  rebuildId,
                  generation,
                  attempt: attempt.attempt,
                  requestedPositions: attempt.requestedPositions,
                  finiteSampledHeights: attempt.finiteSampledHeights,
                  invalidSampledHeights: attempt.invalidSampledHeights,
                },
              );
            },
          );
          finiteSampledHeights = sampled.finiteSampledHeights;
          invalidSampledHeights = sampled.invalidSampledHeights;
          terrainSampleAttempts = sampled.attempts;
          finishWindDiagnosticPhase(terrainPhase, {
            rebuildId,
            generation,
            attempts: terrainSampleAttempts,
            returnedPositions:
              finiteSampledHeights + invalidSampledHeights,
            finiteSampledHeights,
            invalidSampledHeights,
          });
        } catch (error) {
          finishWindDiagnosticPhase(terrainPhase, {
            rebuildId,
            generation,
            error: String(error),
          });
          recordWindDiagnosticEvent("arrows.terrain-sampling-error", {
            rebuildId,
            generation,
            error: String(error),
          });
          console.warn("Unable to sample terrain for wind arrows", error);
          if (!published && isCurrentRebuild()) {
            lastRequestedStepRef.current = -1;
            disposition = "terrain-error";
          }
          return;
        }

        if (!isCurrentRebuild()) {
          abandonInFlightRebuild();
          return;
        }

        samplingMisses = missingHeightRequests(
          samplingCoordinates,
          heightCache,
        );
        cacheHits = samplingCoordinates.size - samplingMisses.length;
        const unresolvedDisplay = missingHeightRequests(
          displayCoordinates,
          heightCache,
        );
        if (!published && unresolvedDisplay.length > 0) {
          lastRequestedStepRef.current = -1;
          disposition = "terrain-unavailable";
          recordWindDiagnosticEvent("arrows.terrain-sample-incomplete", {
            rebuildId,
            generation,
            attempts: terrainSampleAttempts,
            finiteSampledHeights,
            invalidSampledHeights,
            unresolvedDisplay: unresolvedDisplay.length,
          });
          if (canScheduleTerrainRetry) {
            terrainRetryTimerRef.current = window.setTimeout(() => {
              terrainRetryTimerRef.current = null;
              if (!isCurrentRebuild()) return;
              void rebuildArrowsRef.current(
                step,
                renderSettings,
                renderHeightAboveGround,
                "terrain-retry",
                false,
              );
            }, EMPTY_TERRAIN_SAMPLE_RETRY_DELAY_MS);
          }
          return;
        }

        if (!published) {
          published = publishCollection(
            cacheHits,
            samplingMisses.length,
            finiteSampledHeights,
            invalidSampledHeights,
          );
          if (published) disposition = "completed";
        }
      } finally {
        finishWindDiagnosticPhase(totalPhase, {
          rebuildId,
          generation,
          disposition,
        });
        endWindDiagnosticRebuild(
          rebuildId,
          disposition,
          {
            generation,
            currentGeneration: generationRef.current,
            primitiveCount: viewer.isDestroyed()
              ? null
              : viewer.scene.primitives.length,
          },
        );
      }
    },
    [viewer, windData],
  );
  rebuildArrowsRef.current = rebuildArrows;

  useEffect(() => {
    if (!viewer || !windData) return;

    const viewerId = getWindDiagnosticObjectId(viewer, "viewer");
    recordWindDiagnosticEvent("arrows.overlay-mount", {
      viewerId,
      mountReason,
      windWidth: windData.width,
      windHeight: windData.height,
    });
    const removeListener = viewer.camera.moveEnd.addEventListener(() => {
      const currentSettings = settingsRef.current;
      const step = computeSubsampleStep(
        viewer.camera.positionCartographic.height,
        currentSettings,
      );
      recordWindDiagnosticEvent("arrows.camera-move-end", {
        viewerId,
        requestedStep: step,
        lastRequestedStep: lastRequestedStepRef.current,
        cameraAltitude: viewer.camera.positionCartographic.height,
      });
      if (step !== lastRequestedStepRef.current) {
        void rebuildArrows(
          step,
          currentSettings,
          heightAboveGroundRef.current,
          "camera-density-threshold",
        );
      }
    });
    cameraListenerRef.current = removeListener;
    recordWindDiagnosticEvent("arrows.camera-listener-added", {
      viewerId,
    });

    return () => {
      recordWindDiagnosticEvent("arrows.overlay-unmount", {
        viewerId,
        activeCollectionId: polylineCollectionRef.current
          ? getWindDiagnosticObjectId(
              polylineCollectionRef.current,
              "collection",
            )
          : null,
      });
      invalidatePendingRebuilds();
      lastRequestedStepRef.current = -1;
      cameraListenerRef.current?.();
      cameraListenerRef.current = null;
      recordWindDiagnosticEvent("arrows.camera-listener-removed", {
        viewerId,
      });
      const removedCollection = polylineCollectionRef.current;
      const removedCollectionId = removedCollection
        ? getWindDiagnosticObjectId(removedCollection, "collection")
        : null;
      const removed = removeCollection(viewer, removedCollection);
      recordWindDiagnosticEvent("arrows.collection-cleanup", {
        viewerId,
        collectionId: removedCollectionId,
        removed,
        primitiveCount: viewer.isDestroyed()
          ? null
          : viewer.scene.primitives.length,
      });
      polylineCollectionRef.current = null;
      setLatestWindCollection(null);
      updateWindDiagnosticContext({ arrowCollection: null });
      if (terrainRetryTimerRef.current !== null) {
        window.clearTimeout(terrainRetryTimerRef.current);
        terrainRetryTimerRef.current = null;
      }
    };
  }, [
    viewer,
    windData,
    mountReason,
    rebuildArrows,
    invalidatePendingRebuilds,
  ]);

  useEffect(() => {
    if (!viewer || !windData) return;

    const step = computeSubsampleStep(
      viewer.camera.positionCartographic.height,
      settings,
    );
    const previousInputs = previousRenderInputsRef.current;
    let trigger: string = mountReason;
    if (previousInputs) {
      if (previousInputs.viewer !== viewer) {
        trigger = "viewer";
      } else if (previousInputs.windData !== windData) {
        trigger = "wind-data";
      } else if (previousInputs.settings !== settings) {
        trigger = "settings";
      } else if (
        previousInputs.heightAboveGround !== heightAboveGround
      ) {
        trigger = "wind-height";
      }
    }
    previousRenderInputsRef.current = {
      viewer,
      windData,
      settings,
      heightAboveGround,
    };
    void rebuildArrows(
      step,
      settings,
      heightAboveGround,
      trigger,
    );
  }, [
    viewer,
    windData,
    settings,
    heightAboveGround,
    mountReason,
    rebuildArrows,
  ]);

  useEffect(() => {
    if (polylineCollectionRef.current) {
      polylineCollectionRef.current.show = visible;
      const collectionId = getWindDiagnosticObjectId(
        polylineCollectionRef.current,
        "collection",
      );
      markWindSceneMutation("arrows.visibility-change", {
        collectionId,
        visible,
      });
    } else {
      recordWindDiagnosticEvent("arrows.visibility-change", {
        collectionId: null,
        visible,
      });
    }
  }, [visible]);

  return null;
}

function settingsForFullGridStep(
  settings: ArrowVisualizationSettings,
): ArrowVisualizationSettings {
  if (settings.minimumSpeedMps === 0) return settings;
  return { ...settings, minimumSpeedMps: 0 };
}

function missingHeightRequests(
  coordinates: Map<string, GeographicCoordinate>,
  cache: Map<string, number>,
): TerrainHeightRequest[] {
  const pending: TerrainHeightRequest[] = [];
  for (const [key, coordinate] of coordinates) {
    if (cache.has(key)) continue;
    pending.push({
      key,
      position: Cartographic.fromDegrees(
        coordinate.longitude,
        coordinate.latitude,
      ),
    });
  }
  return pending;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, milliseconds);
  });
}

async function sampleTerrainHeights(
  terrainProvider: TerrainProvider,
  requests: TerrainHeightRequest[],
  acceptHeight: (key: string, height: number) => void,
  shouldContinue: () => boolean,
  onAttempt: (attempt: TerrainSampleAttempt) => void,
): Promise<{
  finiteSampledHeights: number;
  invalidSampledHeights: number;
  attempts: number;
}> {
  let finiteSampledHeights = 0;
  let invalidSampledHeights = requests.length;
  let attempts = 0;
  let remaining = requests;

  for (let attempt = 1; attempt <= TERRAIN_SAMPLE_ATTEMPTS; attempt += 1) {
    if (!shouldContinue() || remaining.length === 0) {
      break;
    }
    if (attempt > 1) {
      await delay(TERRAIN_SAMPLE_RETRY_DELAY_MS);
      if (!shouldContinue()) {
        break;
      }
    }

    attempts = attempt;
    const sampledPositions = await enqueueTerrainSample(() => {
      if (!shouldContinue()) return Promise.resolve(null);
      return sampleTerrainPositions(
        terrainProvider,
        remaining.map((request) => request.position),
      );
    });
    if (!sampledPositions || !shouldContinue()) break;
    const stillMissing: TerrainHeightRequest[] = [];
    let attemptFinite = 0;
    for (let index = 0; index < remaining.length; index += 1) {
      const request = remaining[index];
      const position = sampledPositions[index];
      if (!request) continue;
      if (position && Number.isFinite(position.height)) {
        acceptHeight(request.key, position.height);
        attemptFinite += 1;
        finiteSampledHeights += 1;
      } else {
        stillMissing.push(request);
      }
    }
    invalidSampledHeights = stillMissing.length;
    onAttempt({
      attempt,
      requestedPositions: remaining.length,
      finiteSampledHeights: attemptFinite,
      invalidSampledHeights,
    });
    remaining = stillMissing;
  }

  return {
    finiteSampledHeights,
    invalidSampledHeights,
    attempts,
  };
}

function collectAnchorCoordinates(
  arrows: ArrowData[],
): Map<string, GeographicCoordinate> {
  const coordinates = new Map<string, GeographicCoordinate>();

  for (const arrow of arrows) {
    const anchor = arrow.shaft[0];
    if (
      Number.isFinite(anchor.longitude) &&
      Number.isFinite(anchor.latitude)
    ) {
      coordinates.set(coordinateKey(anchor), anchor);
    }
  }

  return coordinates;
}

function buildPolylineCollection(
  arrows: ArrowData[],
  heightCache: Map<string, number>,
  heightOffsetM: number,
  lineWidthPx: number,
  gridWidth: number,
  gridHeight: number,
): {
  collection: PolylineCollection;
  stats: {
    renderedArrows: number;
    skippedArrows: number;
    polylineCount: number;
    expectedPolylineCount: number;
    renderedOccupancy: number[][];
    skippedOccupancy: number[][];
  };
} {
  const collection = new PolylineCollection();
  let renderedArrows = 0;
  let skippedArrows = 0;
  const renderedOccupancy = createOccupancyGrid();
  const skippedOccupancy = createOccupancyGrid();

  for (const arrow of arrows) {
    const anchor = arrow.shaft[0];
    const terrainHeight = heightCache.get(coordinateKey(anchor));
    if (
      terrainHeight === undefined ||
      !Number.isFinite(terrainHeight) ||
      !Number.isFinite(heightOffsetM)
    ) {
      skippedArrows += 1;
      incrementArrowOccupancy(
        skippedOccupancy,
        arrow.sourceIndex,
        gridWidth,
        gridHeight,
      );
      continue;
    }
    const shaft = coordinatesToCartesian(
      arrow.shaft,
      terrainHeight,
      heightOffsetM,
    );
    const arrowhead = coordinatesToCartesian(
      arrow.arrowhead,
      terrainHeight,
      heightOffsetM,
    );

    collection.add({
      positions: shaft,
      width: lineWidthPx,
      material: Material.fromType("Color", { color: arrow.color }),
    });
    collection.add({
      positions: arrowhead,
      width: lineWidthPx,
      material: Material.fromType("Color", { color: arrow.color }),
    });
    renderedArrows += 1;
    incrementArrowOccupancy(
      renderedOccupancy,
      arrow.sourceIndex,
      gridWidth,
      gridHeight,
    );
  }

  return {
    collection,
    stats: {
      renderedArrows,
      skippedArrows,
      polylineCount: collection.length,
      expectedPolylineCount: arrows.length * 2,
      renderedOccupancy,
      skippedOccupancy,
    },
  };
}

function createOccupancyGrid(): number[][] {
  return Array.from({ length: 4 }, () => Array<number>(4).fill(0));
}

function incrementArrowOccupancy(
  occupancy: number[][],
  sourceIndex: number,
  gridWidth: number,
  gridHeight: number,
): void {
  const row = Math.floor(sourceIndex / gridWidth);
  const col = sourceIndex % gridWidth;
  const rowBand = Math.min(3, Math.floor((row / gridHeight) * 4));
  const colBand = Math.min(3, Math.floor((col / gridWidth) * 4));
  const band = occupancy[rowBand];
  if (band) {
    band[colBand] = (band[colBand] ?? 0) + 1;
  }
}

function coordinatesToCartesian(
  coordinates: GeographicCoordinate[],
  terrainHeight: number,
  heightOffsetM: number,
): Cartesian3[] {
  const altitude = terrainHeight + heightOffsetM;
  return coordinates.map((coordinate) =>
    Cartesian3.fromDegrees(
      coordinate.longitude,
      coordinate.latitude,
      altitude,
    ),
  );
}

function coordinateKey(coordinate: GeographicCoordinate): string {
  return `${coordinate.longitude.toFixed(8)},${coordinate.latitude.toFixed(8)}`;
}

function removeCollection(
  viewer: CesiumViewer,
  collection: PolylineCollection | null,
): boolean {
  if (!collection || viewer.isDestroyed()) return false;
  return viewer.scene.primitives.remove(collection);
}
