import { ApiError, buildDownloadUrl, get, getDemoFile, post } from "./client";
import type {
  ForecastCreate,
  ForecastOutputResponse,
  ForecastResponse,
  ForecastStatus,
  PaginatedForecastResponse,
  WindFieldResponse,
} from "./types";

export interface ListForecastsParams {
  status?: ForecastStatus;
  forecastAreaId?: string;
  limit?: number;
  offset?: number;
}

export function createForecast(
  body: ForecastCreate,
): Promise<ForecastResponse> {
  return post<ForecastResponse>("/forecasts/", body);
}

export function listForecasts(
  params: ListForecastsParams = {},
  signal?: AbortSignal,
): Promise<PaginatedForecastResponse> {
  const searchParams = new URLSearchParams();
  if (params.status) searchParams.set("status", params.status);
  if (params.forecastAreaId)
    searchParams.set("forecast_area_id", params.forecastAreaId);
  if (params.limit != null) searchParams.set("limit", String(params.limit));
  if (params.offset != null) searchParams.set("offset", String(params.offset));

  const query = searchParams.toString();
  const path = query ? `/forecasts/?${query}` : "/forecasts/";
  return get<PaginatedForecastResponse>(path, signal);
}

export function getForecast(
  id: string,
  signal?: AbortSignal,
): Promise<ForecastResponse> {
  if (import.meta.env.MODE === "demo") {
    if (id !== "berthoud-pass") {
      return Promise.reject(new ApiError(404, "Unknown demo forecast"));
    }
    return getDemoFile<ForecastResponse>("forecast.json", signal);
  }
  return get<ForecastResponse>(`/forecasts/${id}`, signal);
}

export function getForecastOutput(
  id: string,
  signal?: AbortSignal,
): Promise<ForecastOutputResponse> {
  if (import.meta.env.MODE === "demo") {
    return getDemoFile<ForecastOutputResponse>("output.json", signal);
  }
  return get<ForecastOutputResponse>(`/forecasts/${id}/output`, signal);
}

export function getForecastOutputDownloadUrl(
  forecastId: string,
  filename: string,
): string {
  if (import.meta.env.MODE === "demo") {
    return `/demo/berthoud-pass/files/${encodeURIComponent(filename)}`;
  }
  return buildDownloadUrl(`/forecasts/${forecastId}/output/${filename}`);
}

export function getWindField(
  forecastId: string,
  timestep: number,
  signal?: AbortSignal,
): Promise<WindFieldResponse> {
  if (import.meta.env.MODE === "demo") {
    return getDemoFile<WindFieldResponse>(`wind-${timestep}.json`, signal);
  }
  return get<WindFieldResponse>(
    `/forecasts/${forecastId}/wind-field/${timestep}`,
    signal,
  );
}
