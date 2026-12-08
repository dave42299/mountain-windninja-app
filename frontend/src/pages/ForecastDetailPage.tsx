import {
  Profiler,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ProfilerOnRenderCallback,
} from "react";
import { useParams, useNavigate, Navigate } from "react-router";
import { format } from "date-fns";
import {
  ArrowLeft,
  AlertCircle,
  SearchX,
  Wind,
  EyeOff,
  ArrowUpRight,
  Waves,
} from "lucide-react";
import type { Viewer as CesiumViewer } from "cesium";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { ApiError } from "@/api/client";
import StatusBadge from "@/components/StatusBadge";
import StepIndicator from "@/components/StepIndicator";
import CesiumDetailMap from "@/components/CesiumDetailMap";
import OutputViewer from "@/components/OutputViewer";
import WindOverlay from "@/components/WindOverlay";
import WindArrowOverlay from "@/components/WindArrowOverlay";
import WindSpeedRaster from "@/components/WindSpeedRaster";
import TimelineScrubber from "@/components/TimelineScrubber";
import WindLegend from "@/components/WindLegend";
import WindVisualizationTuningPanel, {
  type WindSettingsInteraction,
} from "@/components/WindVisualizationTuningPanel";
import { useForecast, useWindField } from "@/hooks/use-forecasts";
import { ACTIVE_STATUSES } from "@/api/types";
import {
  createDefaultWindVisualizationSettings,
  loadWindVisualizationSettings,
  saveWindVisualizationSettings,
  type WindVisualizationSettings,
} from "@/lib/wind-visualization-settings";
import {
  getWindDiagnosticObjectId,
  markWindSceneMutation,
  recordWindDiagnosticEvent,
  updateWindDiagnosticContext,
} from "@/lib/wind-visualization-diagnostics";

type WindVizMode = "arrows" | "particles";

export default function ForecastDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const isDemo = import.meta.env.MODE === "demo";
  const { data: forecast, isLoading, error } = useForecast(id);

  const [currentTimestep, setCurrentTimestep] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [windVisible, setWindVisible] = useState(true);
  const [windVizMode, setWindVizMode] = useState<WindVizMode>("arrows");
  const [visualizationSettings, setVisualizationSettings] = useState(() =>
    import.meta.env.DEV
      ? loadWindVisualizationSettings()
      : createDefaultWindVisualizationSettings(),
  );
  const [viewer, setViewer] = useState<CesiumViewer | null>(null);
  const arrowRemountCountRef = useRef(0);

  const isCompleted = forecast?.status === "completed";

  const { data: windData } = useWindField(
    forecast?.id,
    currentTimestep,
    forecast?.status,
  );

  const handleViewerReady = useCallback((viewer: CesiumViewer | null) => {
    if (import.meta.env.DEV) {
      recordWindDiagnosticEvent("ui.viewer-ready", {
        viewerId: viewer
          ? getWindDiagnosticObjectId(viewer, "viewer")
          : null,
      });
    }
    setViewer(viewer);
  }, []);

  const handlePlayToggle = useCallback(() => {
    const next = !isPlaying;
    markWindSceneMutation("ui.playback-change", {
      previous: isPlaying,
      next,
    });
    setIsPlaying(next);
  }, [isPlaying]);

  const handleTimestepChange = useCallback((timestep: number) => {
    markWindSceneMutation("ui.timestep-change", {
      timestep,
    });
    setCurrentTimestep(timestep);
  }, []);

  const handleVisibilityChange = useCallback(() => {
    const next = !windVisible;
    markWindSceneMutation("ui.wind-visibility-change", {
      previous: windVisible,
      next,
    });
    setWindVisible(next);
  }, [windVisible]);

  const handleVisualizationModeChange = useCallback(
    (mode: WindVizMode) => {
      if (mode === "arrows" && windVizMode !== "arrows") {
        arrowRemountCountRef.current += 1;
      }
      markWindSceneMutation("ui.visualization-mode-change", {
        previous: windVizMode,
        next: mode,
      });
      setWindVizMode(mode);
    },
    [windVizMode],
  );

  const handleVisualizationSettingsChange = useCallback(
    (
      nextSettings: WindVisualizationSettings,
      interaction: WindSettingsInteraction,
    ) => {
      markWindSceneMutation("ui.visualization-settings-change", {
        interaction,
        previous: visualizationSettings,
        next: nextSettings,
      });
      setVisualizationSettings(nextSettings);
    },
    [visualizationSettings],
  );

  const resetDiagnosticBaseline = useCallback(() => {
    const defaultSettings = createDefaultWindVisualizationSettings();
    markWindSceneMutation("harness-reset-state", {
      mode: "arrows",
      visible: true,
      timestep: 0,
      settings: {
        ...defaultSettings,
        arrows: {
          ...defaultSettings.arrows,
          densityMode: "fixed",
          fixedGridStep: 4,
        },
      },
    });
    if (windVizMode !== "arrows") {
      arrowRemountCountRef.current += 1;
    }
    setWindVizMode("arrows");
    setWindVisible(true);
    setCurrentTimestep(0);
    setIsPlaying(false);
    setVisualizationSettings({
      ...defaultSettings,
      arrows: {
        ...defaultSettings.arrows,
        densityMode: "fixed",
        fixedGridStep: 4,
      },
    });
  }, [windVizMode]);

  const handleProfilerRender = useCallback<ProfilerOnRenderCallback>(
    (
      profilerId,
      phase,
      actualDuration,
      baseDuration,
      startTime,
      commitTime,
    ) => {
      recordWindDiagnosticEvent("react.profiler-commit", {
        profilerId,
        phase,
        actualDuration,
        baseDuration,
        startTime,
        commitTime,
      });
    },
    [],
  );

  useEffect(() => {
    if (import.meta.env.DEV) {
      saveWindVisualizationSettings(visualizationSettings);
    }
  }, [visualizationSettings]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;

    updateWindDiagnosticContext({
      routeId: id ?? null,
      forecastId: forecast?.id ?? null,
      forecastStatus: forecast?.status ?? null,
      solver: forecast?.solver_type ?? null,
      timestep: currentTimestep,
      timestepCount: windData?.timestep_count ?? null,
      mode: windVizMode,
      visible: windVisible,
      settings: visualizationSettings,
      viewerId: viewer
        ? getWindDiagnosticObjectId(viewer, "viewer")
        : null,
      windField: windData
        ? {
            width: windData.width,
            height: windData.height,
            speedMin: windData.speed_min,
            speedMax: windData.speed_max,
          }
        : null,
    });
    recordWindDiagnosticEvent("ui.forecast-state", {
      routeId: id ?? null,
      forecastId: forecast?.id ?? null,
      forecastStatus: forecast?.status ?? null,
      timestep: currentTimestep,
      hasWindData: windData !== undefined,
    });
  }, [
    id,
    forecast?.id,
    forecast?.solver_type,
    forecast?.status,
    currentTimestep,
    windData,
    windVizMode,
    windVisible,
    visualizationSettings,
    viewer,
  ]);

  if (!id) {
    return <Navigate to="/dashboard" replace />;
  }

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <p className="text-sm text-muted-foreground">Loading forecast...</p>
      </div>
    );
  }

  const isNotFound = error instanceof ApiError && error.status === 404;

  if (isNotFound) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4">
        <SearchX className="h-10 w-10 text-muted-foreground/50" />
        <p className="text-sm text-muted-foreground">
          This forecast doesn't exist or has been removed.
        </p>
        <Button variant="outline" size="sm" onClick={() => navigate(isDemo ? "/" : "/dashboard")}>
          {isDemo ? "Open demo" : "Go to dashboard"}
        </Button>
      </div>
    );
  }

  if (error || !forecast) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3">
        <p className="text-sm text-destructive">
          {error?.message ?? "Failed to load forecast"}
        </p>
        <Button variant="outline" size="sm" onClick={() => navigate(-1)}>
          Go back
        </Button>
      </div>
    );
  }

  const isActive = ACTIVE_STATUSES.has(forecast.status);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl p-6">
        {!isDemo && <Button
          variant="ghost"
          size="sm"
          className="mb-4 gap-1.5"
          onClick={() => navigate(-1)}
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </Button>}

        <div className="flex items-center gap-3">
          <StatusBadge status={forecast.status} className="text-sm px-3 py-1" />
          <h1 className="text-2xl font-bold">{isDemo ? "Berthoud Pass forecast" : "Forecast"}</h1>
        </div>

        {isDemo && (
          <p className="mt-2 text-sm">
            Precomputed WindNinja forecast · Starts {new Date(forecast.forecast_start).toISOString().slice(0, 16).replace("T", " ")} UTC
          </p>
        )}
        <p className="mt-1 font-mono text-sm text-muted-foreground">
          {forecast.center_latitude.toFixed(5)},{" "}
          {forecast.center_longitude.toFixed(5)}
        </p>

        {isActive && (
          <Card className="mt-6">
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Progress</CardTitle>
              <CardDescription>Pipeline is running...</CardDescription>
            </CardHeader>
            <CardContent>
              <StepIndicator currentStatus={forecast.status} />
            </CardContent>
          </Card>
        )}

        {forecast.status === "failed" && forecast.error_message && (
          <div className="mt-6 flex items-start gap-3 rounded-lg border border-destructive/50 bg-destructive/5 p-4">
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
            <div>
              <p className="text-sm font-medium text-destructive">
                Forecast failed
              </p>
              <p className="mt-1 text-sm text-muted-foreground">
                {forecast.error_message}
              </p>
            </div>
          </div>
        )}

        {isCompleted && (
          <div className="relative mt-6 overflow-hidden rounded-lg border">
            <Profiler
              id="wind-rendering"
              onRender={handleProfilerRender}
            >
              <>
                <div className="h-[450px]">
                  <CesiumDetailMap
                    latitude={forecast.center_latitude}
                    longitude={forecast.center_longitude}
                    sizeKm={forecast.size_km}
                    onViewerReady={handleViewerReady}
                  />
                </div>

                {windVizMode === "arrows" ? (
                  <WindArrowOverlay
                    viewer={viewer}
                    windData={windData ?? null}
                    settings={visualizationSettings.arrows}
                    visible={windVisible}
                    heightAboveGround={forecast.output_wind_height}
                    mountReason={
                      arrowRemountCountRef.current > 0
                        ? "remount"
                        : "initial"
                    }
                  />
                ) : (
                  <>
                    <WindSpeedRaster
                      viewer={viewer}
                      windData={windData ?? null}
                      visible={windVisible}
                    />
                    <WindOverlay
                      viewer={viewer}
                      windData={windData ?? null}
                      settings={visualizationSettings.particles}
                      visible={windVisible}
                      particleHeight={forecast.output_wind_height}
                    />
                  </>
                )}
              </>
            </Profiler>

            <div className="p-2 md:absolute md:bottom-3 md:left-3 md:z-10 md:p-0">
              {windData && (
                <TimelineScrubber
                  timestepCount={windData.timestep_count}
                  currentTimestep={currentTimestep}
                  onTimestepChange={handleTimestepChange}
                  validTime={windData.valid_time}
                  isPlaying={isPlaying}
                  onPlayToggle={handlePlayToggle}
                />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 p-2 md:absolute md:bottom-3 md:right-3 md:z-10 md:flex-col md:items-end md:p-0">
              {windData && (
                <WindLegend
                  speedMinMps={windData.speed_min}
                  speedMaxMps={windData.speed_max}
                />
              )}
              <div className="flex gap-1">
                <Button
                  variant="outline"
                  size="sm"
                  className={modeButtonClass(windVizMode === "arrows")}
                  onClick={() =>
                    handleVisualizationModeChange("arrows")
                  }
                >
                  <ArrowUpRight className="h-3.5 w-3.5" />
                  Arrows
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className={modeButtonClass(windVizMode === "particles")}
                  onClick={() =>
                    handleVisualizationModeChange("particles")
                  }
                >
                  <Waves className="h-3.5 w-3.5" />
                  Particles
                </Button>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5 bg-background/90 backdrop-blur-sm"
                onClick={handleVisibilityChange}
              >
                {windVisible ? (
                  <>
                    <EyeOff className="h-3.5 w-3.5" />
                    Hide wind
                  </>
                ) : (
                  <>
                    <Wind className="h-3.5 w-3.5" />
                    Show wind
                  </>
                )}
              </Button>
              {import.meta.env.DEV && (
                <WindVisualizationTuningPanel
                  mode={windVizMode}
                  settings={visualizationSettings}
                  onChange={handleVisualizationSettingsChange}
                  viewer={viewer}
                  centerLatitude={forecast.center_latitude}
                  centerLongitude={forecast.center_longitude}
                  onResetDiagnosticBaseline={
                    resetDiagnosticBaseline
                  }
                />
              )}
            </div>
          </div>
        )}

        <div className="mt-6 grid gap-6 md:grid-cols-2">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Configuration</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <Row label="Weather model" value={forecast.weather_model.toUpperCase()} />
              <Row
                label="Solver"
                value={
                  forecast.solver_type === "momentum"
                    ? "Momentum (OpenFOAM)"
                    : "Mass Conservation"
                }
              />
              <Row label="Wind height" value={`${forecast.output_wind_height} m`} />
              <Row label="Domain size" value={`${forecast.size_km} km`} />
              <Row label="Duration" value={`${forecast.duration_hours} hours`} />
              <Row
                label="Forecast start"
                value={format(new Date(forecast.forecast_start), "MMM d, yyyy HH:mm")}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Timestamps</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <Row
                label="Created"
                value={format(new Date(forecast.created_at), "MMM d, yyyy HH:mm:ss")}
              />
              {forecast.started_at && (
                <Row
                  label="Started"
                  value={format(new Date(forecast.started_at), "MMM d, yyyy HH:mm:ss")}
                />
              )}
              {forecast.completed_at && (
                <Row
                  label="Completed"
                  value={format(new Date(forecast.completed_at), "MMM d, yyyy HH:mm:ss")}
                />
              )}
              <Row
                label="Last updated"
                value={format(new Date(forecast.updated_at), "MMM d, yyyy HH:mm:ss")}
              />
            </CardContent>
          </Card>
        </div>

        <div className="mt-6">
          <OutputViewer forecastId={forecast.id} status={forecast.status} />
        </div>

        {!isCompleted && (
          <Card className="mt-6">
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Location</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="h-64 overflow-hidden rounded-md border">
                <CesiumDetailMap
                  latitude={forecast.center_latitude}
                  longitude={forecast.center_longitude}
                  sizeKm={forecast.size_km}
                />
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}

function modeButtonClass(isSelected: boolean): string {
  const surface =
    "gap-1.5 bg-background/90 text-foreground backdrop-blur-sm";
  return isSelected ? `${surface} border-primary` : surface;
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium">{value}</span>
    </div>
  );
}
