import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Viewer, Entity, PointGraphics } from "resium";
import {
  Cartesian3,
  Color,
  HeadingPitchRange,
  HeightReference,
  Matrix4,
  Math as CesiumMath,
  type Viewer as CesiumViewer,
} from "cesium";
import {
  terrainProvider,
  buildDomainRectangle,
  enableTerrainDepthTest,
  PIN_COLOR,
} from "@/lib/cesium-utils";
import { loadDemoMap, type DemoMapSources } from "@/lib/demo-terrain";
import { Button } from "@/components/ui/button";
import DomainOverlay from "@/components/DomainOverlay";
import GlobeLoadGate from "@/components/GlobeLoadGate";
import { watchGroundGeometry } from "@/lib/ground-geometry-retry";
import {
  getWindDiagnosticObjectId,
  markWindSceneMutation,
  noteWindPostRender,
  recordWindDiagnosticEvent,
  setWindTileLoadCount,
  updateWindDiagnosticContext,
} from "@/lib/wind-visualization-diagnostics";

interface CesiumDetailMapProps {
  latitude: number;
  longitude: number;
  sizeKm: number;
  onViewerReady?: (viewer: CesiumViewer | null) => void;
}

export default function CesiumDetailMap(props: CesiumDetailMapProps) {
  return import.meta.env.MODE === "demo" ? <DemoDetailMap {...props} /> : <DetailViewer {...props} />;
}

function DemoDetailMap(props: CesiumDetailMapProps) {
  const [sources, setSources] = useState<DemoMapSources | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let mounted = true;
    void loadDemoMap().then(
      (loaded) => {
        if (mounted) setSources(loaded);
      },
      () => {
        if (mounted) setError(true);
      },
    );
    return () => {
      mounted = false;
    };
  }, [attempt]);

  if (sources) return <DetailViewer {...props} demoSources={sources} />;
  return (
    <div role="status" className="flex h-full flex-col items-center justify-center gap-2">
      <p>{error ? "The Berthoud Pass terrain could not be loaded." : "Loading Berthoud Pass terrain…"}</p>
      {error && (
        <Button variant="outline" size="sm" onClick={() => {
          setError(false);
          setAttempt((current) => current + 1);
        }}>
          Try again
        </Button>
      )}
    </div>
  );
}

function DetailViewer({
  latitude,
  longitude,
  sizeKm,
  onViewerReady,
  demoSources,
}: CesiumDetailMapProps & { demoSources?: DemoMapSources }) {
  const viewerRef = useRef<CesiumViewer>(null);
  const [viewer, setViewer] = useState<CesiumViewer | null>(null);
  const [diagnosticViewer, setDiagnosticViewer] =
    useState<CesiumViewer | null>(null);

  const viewerRefCallback = useCallback(
    (ref: { cesiumElement?: CesiumViewer } | null) => {
      const viewer = ref?.cesiumElement ?? null;
      if (viewerRef.current === viewer) return;

      const previousViewer = viewerRef.current;
      viewerRef.current = viewer;
      setViewer(viewer);
      if (import.meta.env.DEV) {
        setDiagnosticViewer(viewer);
        recordWindDiagnosticEvent("viewer.ref-change", {
          previousViewerId: previousViewer
            ? getWindDiagnosticObjectId(previousViewer, "viewer")
            : null,
          viewerId: viewer
            ? getWindDiagnosticObjectId(viewer, "viewer")
            : null,
          attached: viewer !== null,
        });
      }
      if (!viewer) {
        onViewerReady?.(null);
        return;
      }

      enableTerrainDepthTest(viewer);
      if (demoSources) {
        viewer.scene.globe.cartographicLimitRectangle = demoSources.rectangle;
        viewer.imageryLayers.addImageryProvider(demoSources.imagery);
        resetDemoCamera(viewer, demoSources, latitude, longitude, sizeKm);
      } else {
        viewer.camera.flyTo({
          destination: Cartesian3.fromDegrees(longitude, latitude, 30_000),
          orientation: {
            heading: 0,
            pitch: CesiumMath.toRadians(-90),
            roll: 0,
          },
          duration: 0,
        });
      }

      if (import.meta.env.DEV) {
        const camera = readCameraState(viewer);
        updateWindDiagnosticContext({ camera });
        markWindSceneMutation("viewer.initial-camera", {
          viewerId: getWindDiagnosticObjectId(viewer, "viewer"),
          camera,
        });
      }
      onViewerReady?.(viewer);
    },
    [latitude, longitude, sizeKm, onViewerReady, demoSources],
  );

  useEffect(() => {
    if (!import.meta.env.DEV) return;

    recordWindDiagnosticEvent("viewer.component-mount", {
      latitude,
      longitude,
      sizeKm,
    });
    return () => {
      recordWindDiagnosticEvent("viewer.component-unmount", {
        viewerId: viewerRef.current
          ? getWindDiagnosticObjectId(viewerRef.current, "viewer")
          : null,
      });
    };
  }, [latitude, longitude, sizeKm]);

  useEffect(() => {
    if (!import.meta.env.DEV || !diagnosticViewer) return;

    const viewerId = getWindDiagnosticObjectId(
      diagnosticViewer,
      "viewer",
    );
    recordWindDiagnosticEvent("viewer.listeners-added", {
      viewerId,
      camera: readCameraState(diagnosticViewer),
    });

    const removeMoveStart =
      diagnosticViewer.camera.moveStart.addEventListener(() => {
        markWindSceneMutation("camera.move-start", {
          viewerId,
          camera: readCameraState(diagnosticViewer),
        });
      });
    const removeMoveEnd =
      diagnosticViewer.camera.moveEnd.addEventListener(() => {
        updateWindDiagnosticContext({
          camera: readCameraState(diagnosticViewer),
        });
        markWindSceneMutation("camera.move-end", {
          viewerId,
          camera: readCameraState(diagnosticViewer),
        });
      });
    const removeTileLoad =
      diagnosticViewer.scene.globe.tileLoadProgressEvent.addEventListener(
        (tileLoadCount) => {
          setWindTileLoadCount(tileLoadCount, { viewerId });
        },
      );
    const removeTerrainError =
      diagnosticViewer.terrainProvider.errorEvent.addEventListener(
        (error) => {
          recordWindDiagnosticEvent("terrain.provider-error", {
            viewerId,
            message: error.message,
            x: error.x,
            y: error.y,
            level: error.level,
            timesRetried: error.timesRetried,
            retry: error.retry,
          });
        },
      );
    const removePostRender =
      diagnosticViewer.scene.postRender.addEventListener(() => {
        noteWindPostRender({
          viewerId,
          camera: readCameraState(diagnosticViewer),
        });
      });

    markWindSceneMutation("viewer.listeners-ready", {
      viewerId,
      camera: readCameraState(diagnosticViewer),
    });

    return () => {
      removeMoveStart();
      removeMoveEnd();
      removeTileLoad();
      removeTerrainError();
      removePostRender();
      setWindTileLoadCount(0, { viewerId });
      recordWindDiagnosticEvent("viewer.listeners-removed", {
        viewerId,
      });
    };
  }, [diagnosticViewer]);

  useEffect(() => {
    if (!viewer || viewer.isDestroyed()) return;
    return watchGroundGeometry(viewer);
  }, [viewer]);

  const pinPosition = useMemo(
    () => Cartesian3.fromDegrees(longitude, latitude),
    [latitude, longitude],
  );

  const domainRectangle = useMemo(
    () => buildDomainRectangle(latitude, longitude, sizeKm),
    [latitude, longitude, sizeKm],
  );

  return (
    <div className="relative h-full w-full">
      <Viewer
        ref={viewerRefCallback}
        terrainProvider={demoSources?.terrain ?? terrainProvider}
        baseLayer={demoSources ? false : undefined}
        timeline={false}
        animation={false}
        homeButton={false}
        sceneModePicker={false}
        baseLayerPicker={false}
        geocoder={false}
        navigationHelpButton={false}
        fullscreenButton={false}
        infoBox={false}
        selectionIndicator={false}
        scene3DOnly
        style={{ width: "100%", height: "100%" }}
      >
        <Entity position={pinPosition} name="Forecast location">
          <PointGraphics
            pixelSize={12}
            color={PIN_COLOR}
            outlineColor={Color.WHITE}
            outlineWidth={2}
            heightReference={HeightReference.CLAMP_TO_GROUND}
          />
        </Entity>

        <DomainOverlay rectangle={domainRectangle} />
      </Viewer>
      {demoSources && viewer && (
        <Button
          variant="outline"
          size="sm"
          className="absolute left-2 top-2 z-10"
          onClick={() => resetDemoCamera(viewer, demoSources, latitude, longitude, sizeKm)}
        >
          Reset view
        </Button>
      )}
      {!demoSources && <GlobeLoadGate viewer={diagnosticViewer} />}
    </div>
  );
}

function resetDemoCamera(
  viewer: CesiumViewer,
  sources: DemoMapSources,
  latitude: number,
  longitude: number,
  sizeKm: number,
) {
  const target = Cartesian3.fromDegrees(longitude, latitude, sources.elevationAt(longitude, latitude));
  const offset = new HeadingPitchRange(0, CesiumMath.toRadians(-58), sizeKm * 2200);
  viewer.camera.lookAt(target, offset);
  viewer.camera.lookAtTransform(Matrix4.IDENTITY);
}

function readCameraState(viewer: CesiumViewer): {
  longitude: number;
  latitude: number;
  altitude: number;
  heading: number;
  pitch: number;
  roll: number;
} {
  const position = viewer.camera.positionCartographic;
  return {
    longitude: CesiumMath.toDegrees(position.longitude),
    latitude: CesiumMath.toDegrees(position.latitude),
    altitude: position.height,
    heading: CesiumMath.toDegrees(viewer.camera.heading),
    pitch: CesiumMath.toDegrees(viewer.camera.pitch),
    roll: CesiumMath.toDegrees(viewer.camera.roll),
  };
}
