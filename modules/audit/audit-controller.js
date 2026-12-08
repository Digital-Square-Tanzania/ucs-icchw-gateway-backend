import BaseResponse from "../../responders/base-responder.js";
import AuditService from "./audit-service.js";
import { streamServerLogs } from "./server-log-stream.js";

class AuditController {
  static async listActivity(req, res, next) {
    try {
      const result = await AuditService.listActivity(req.query);
      return BaseResponse.success(res, "Manager audit activity", result);
    } catch (error) {
      return next(error);
    }
  }

  static async filters(req, res, next) {
    try {
      const result = await AuditService.filters();
      return BaseResponse.success(res, "Manager audit filters", result);
    } catch (error) {
      return next(error);
    }
  }

  static streamLogs(req, res, next) {
    try {
      return streamServerLogs(req, res);
    } catch (error) {
      return next(error);
    }
  }
}

export default AuditController;
