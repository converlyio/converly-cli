import { apiRequest } from "../http.js";
import { assertIdSegment } from "./ids.js";

const pathFor = (args) => `/sites/${assertIdSegment(args[0], "site id")}/emails`;
const recipients = (flags) => flags.to === undefined ? {} : { recipients: flags.to === "" ? [] : String(flags.to).split(",") };
export const get = ({ args, origin }) => apiRequest(origin, "GET", pathFor(args));
export const digest = ({ args, flags, origin }) => apiRequest(origin, "PUT", `${pathFor(args)}/digest`, { body: { frequency: flags.frequency, ...recipients(flags) } });
export const errors = ({ args, flags, origin }) => apiRequest(origin, "PUT", `${pathFor(args)}/errors`, { body: { mode: flags.mode, ...recipients(flags) } });
function notificationBody(flags) {
  const body = { ...recipients(flags) };
  for (const field of ["name", "operator", "period"]) if (flags[field] !== undefined) body[field] = flags[field];
  if (flags.flow !== undefined) body.flow_id = flags.flow;
  if (flags.threshold !== undefined) {
    if (!/^\d+$/.test(String(flags.threshold))) throw new Error("Use a whole number for --threshold.");
    body.threshold = Number(flags.threshold);
  }
  if (flags.on !== undefined && flags.off !== undefined) throw new Error("Choose either --on or --off.");
  if (flags.on !== undefined) body.enabled = flags.on;
  if (flags.off !== undefined) body.enabled = !flags.off;
  return body;
}
export const createNotification = ({ args, flags, origin }) => apiRequest(origin, "POST", `${pathFor(args)}/notifications`, { body: notificationBody(flags) });
export const updateNotification = ({ args, flags, origin }) => apiRequest(origin, "PATCH", `${pathFor(args)}/notifications/${assertIdSegment(args[1], "notification id")}`, { body: notificationBody(flags) });
export const deleteNotification = ({ args, origin }) => apiRequest(origin, "DELETE", `${pathFor(args)}/notifications/${assertIdSegment(args[1], "notification id")}`);
