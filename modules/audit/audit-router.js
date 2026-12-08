import { Router } from "express";
import AuthMiddleware from "../../middlewares/authentication-middleware.js";
import PermissionMiddleware from "../../middlewares/permission-middleware.js";
import AuditController from "./audit-controller.js";

const router = Router();

router.use(
  AuthMiddleware.authenticate,
  PermissionMiddleware.loadUserPermissions,
  PermissionMiddleware.requirePermission("menu:audit"),
);

router.get("/activity", AuditController.listActivity);
router.get("/activity/filters", AuditController.filters);
router.get("/server-logs/stream", AuditController.streamLogs);

export default router;
