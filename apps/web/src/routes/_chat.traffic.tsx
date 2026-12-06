import { createFileRoute } from "@tanstack/react-router";

import { TrafficPage } from "../components/traffic/TrafficPage";

export const Route = createFileRoute("/_chat/traffic")({
  component: TrafficPage,
});
