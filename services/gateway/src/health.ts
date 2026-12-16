/**
 * Gateway /health liveness probe (T047, research.md R10).
 *
 * Single source of truth for the endpoint so the compose healthcheck and the quickstart
 * smoke both see exactly `{ status: "ok" }`. The QR/session endpoints live on the same
 * app but are separate routes (see index.ts).
 */
import type { RequestHandler } from "express";

export const healthHandler: RequestHandler = (_req, res) => {
  res.json({ status: "ok" });
};
