import { Hono } from "hono";

import { requireSessionMiddleware } from "@/lib/hono/middleware/session";
import type { AppEnv } from "@/lib/hono/types";

import { privateAdminRoutes } from "./admin";
import { privateArchiveRoutes } from "./archive";
import { privateDecisionRoutes } from "./decision";
import { privateNotificationRoutes } from "./notifications";
import { privatePasskeyRoutes } from "./passkey";
import { privateQueryRoutes } from "./query";
import { privateRealtimeRoutes } from "./realtime";
import { privateReleaseRoutes } from "./releases";
import { privateSavedFilterRoutes } from "./saved-filters";
import { privateSessionRoutes } from "./session";

export const privateRoutes = new Hono<AppEnv>();

privateRoutes.use("/*", requireSessionMiddleware());
privateRoutes.route("/session", privateSessionRoutes);
privateRoutes.route("/passkey", privatePasskeyRoutes);
privateRoutes.route("/admin", privateAdminRoutes);
privateRoutes.route("/archive", privateArchiveRoutes);
privateRoutes.route("/decision", privateDecisionRoutes);
privateRoutes.route("/notifications", privateNotificationRoutes);
privateRoutes.route("/realtime", privateRealtimeRoutes);
privateRoutes.route("/releases", privateReleaseRoutes);
privateRoutes.route("/saved-filters", privateSavedFilterRoutes);
privateRoutes.route("/", privateQueryRoutes);
