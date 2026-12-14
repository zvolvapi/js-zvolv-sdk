import { AxiosInstance } from "axios";
import { createApiUrl, createBifrostUrl, getClientType, isLegacyId } from "../../helpers/client";
import { Workspace } from "../../interfaces/workspace.interface";
import {
  API_URLS,
  API_URLS_LEGACY,
  TASK_API_URLS,
  TASK_API_URLS_LEGACY,
  VALKYRIE_TASK_API_URLS,
  USERGROUPS_INDEX,
  BATCH_SUBMISSION_CHUNK,
  appVariables,
} from "../../helpers/constants";
import {
  MediaRef,
  MediaUploadOptions,
  MediaUploadResult,
  UploadedMedia,
  isBlockedUpload,
  fileExtension,
} from "../../helpers/media";
import { BatchOperation, BatchSubmissionResult } from "../../interfaces/submission.interface";
import { BatchSubmissionError } from "../../helpers/batch";
import { UserGroupMembership } from "../../interfaces/auth.interface";
import AuthModule from "../auth";
import { Form } from "../../interfaces/form.interface";

class WorkflowModule {
  private membershipCache = new Map<number, Promise<UserGroupMembership[]>>();

  constructor(
    private httpClient: AxiosInstance,
    private workspaceInstance?: Workspace,
    private auth?: AuthModule,
    /** Builds a media URL (client.mediaUrl); set by ZvolvClient. */
    private mediaUrlBuilder?: (ref: MediaRef, opts?: { withToken?: boolean }) => string
  ) {}

  private async getHeaders(authRequired = false): Promise<Record<string, any>> {
    // Ensure auth is initialized if required
    if (authRequired && this.auth && !this.auth.userInstance) {
      await this.auth.init();
    }

    const headers: Record<string, any> = {};

    // 11955 cookie mode: headerToken is "" (no Authorization; jwt "true" = session cookie); flag off: as before
    const signedIn = !!this.auth?.userInstance?.loginToken;
    const token = this.auth?.headerToken;
    if (authRequired && signedIn) {
      if (token) headers.Authorization = `Bearer ${token}`;
      headers.domain = this.workspaceInstance?.businessDomain;
    } else if (signedIn) {
      headers.jwt = token || "true";
      headers.businessDomain = this.workspaceInstance?.businessDomain;
      headers.device = getClientType();
      headers.businessTagId = this.workspaceInstance?.businessTagId;
    }
    return headers;
  }

  private async handleRequest(
    method: string,
    url: string,
    data?: any,
    authRequired = false,
    isDirect = false
  ) {
    let response;
    try {
      response = await this.httpClient.request({
        method,
        url,
        data,
        headers: await this.getHeaders(authRequired),
      });
    } catch (error: any) {
      const resData = error?.response?.data;
      const message =
        resData?.message ??
        resData?.error_message ??
        (typeof resData?.error === "string" ? resData.error : null) ??
        error?.message ??
        "Error fetching data";
      throw new Error(message);
    }
    if (
      (response.status === 200 || response.status === 201) &&
      response.data.error === false
    ) {
      if(isDirect) return response
      return response.data.data || response.data;
    }
    throw new Error(
      response.data?.message ??
        response.data?.error_message ??
        "Error fetching data"
    );
  }

  async getWorkflows(ZvibeAppProgress?: boolean) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");

    const url = `${API_URLS_LEGACY.workflow}/${this.workspaceInstance.businessTagId}/type?light=true${ZvibeAppProgress ? "&ZvibeAppProgress=true" : ""}`;
    return this.handleRequest("get", url);
  }

  async getDashboards(id: string) {
    const url = `${API_URLS_LEGACY.all_dashboards}?filter=${encodeURIComponent(
      JSON.stringify({ WorkflowTypeID: id, Type: "DASHBOARD" })
    )}`;
    return this.handleRequest("get", url);
  }

  async getDashboard(id: string, zappId: string) {
    const url = `${
      API_URLS_LEGACY.all_dashboards
    }/${id}?filter=${encodeURIComponent(
      JSON.stringify({ WorkflowTypeID: zappId, Type: "DASHBOARD" })
    )}`;
    return this.handleRequest("get", url);
  }

  async elasticSearch(query: any) {
    return this.handleRequest(
      "post",
      API_URLS.elastic_search,
      JSON.parse(query?.toString() || "{}"),
      true
    );
  }

  async getFieldDistinctValues(input: any) {
    const body = typeof input === 'string' ? JSON.parse(input) : input;
    return this.handleRequest(
      "post",
      API_URLS.field_unique_values,
      body,
      true
    );
  }

  async getFormSubmissionFieldValues(
    formTitle: string,
    fieldLabel: string,
    term?: string | null,
    filter?: any
  ) {
    const params: string[] = [];
    params.push(`formtitle=${encodeURIComponent(formTitle)}`);
    params.push(`fieldlabel=${encodeURIComponent(fieldLabel)}`);
    if (term != null && term !== "") {
      params.push(`search=${encodeURIComponent(term)}`);
    }
    if (filter) {
      params.push(`filter=${encodeURIComponent(JSON.stringify(filter))}`);
    }
    const url = `${API_URLS_LEGACY.search_form_submissions}?${params.join("&")}`;
    return this.handleRequest("get", url);
  }

  async getDataSource(input: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");

    const input_data = JSON.parse(input);
    if (!input_data.widgetId) return null;

    const url = createApiUrl(
      API_URLS_LEGACY.get_data_source,
      {
        [appVariables.businessTagID]: this.workspaceInstance.businessTagId,
        [appVariables.widgetId]: input_data.widgetId,
      },
      null,
      { wftype: input_data.wftype }
    );

    return this.handleRequest("get", url, undefined, false);
  }

  async getSingleForm(formId: string): Promise<Form> {
    const url = createApiUrl(API_URLS.fetch_form, { id: formId });
    return this.handleRequest("get", url, undefined, true);
  }

  async getAllNewForms(query: any): Promise<Form> {
    const url = createApiUrl(API_URLS.fetch_all_forms);
    return this.handleRequest("post", url, JSON.parse(query), true);
  }

  async getDocumentTemplates(): Promise<Form> {
    const url = createApiUrl(API_URLS_LEGACY.fetch_document_templates);
    return this.handleRequest("get", url, undefined, false);
  }


  async getAllForm() {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.get_all_form, {});
    url = url.replace(
      new RegExp(`:${appVariables.businessTagID}`, "g"),
      this.workspaceInstance?.businessTagId
    );
    return this.handleRequest("get", url, undefined, false);
  }

  async getSingleFormLegacy(formId: string) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.get_single_form, {
      businessTagId: this.workspaceInstance.businessTagId,
      formID: formId
    });

    return this.handleRequest("get", url, undefined, false);
  }

  async getUserGroup(filter: string): Promise<Form> {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const url = createApiUrl(
      API_URLS_LEGACY.get_usergroups_url,
      { [appVariables.businessTagID]: this.workspaceInstance.businessTagId },
      null,
      { filter }
    );
    return this.handleRequest("get", url, undefined, false, true);
  }

  async checkPermissions(
    resourceId: number,
    opTypes: string[]
  ): Promise<string[]> {
    const url = createApiUrl(API_URLS_LEGACY.check_permissions, {
      resourceId,
    });
    const result = await this.handleRequest("post", url, { opTypes }, false);
    return result?.permissions ?? [];
  }

  async searchMembers(body: string): Promise<Form> {
    const url = createApiUrl(API_URLS_LEGACY.search_users, null, null, {
      filters: JSON.stringify({ HideSpecialUserGroups: true }),
    });
    return this.handleRequest("post", url, JSON.parse(body), false);
  }

  async putWidget(input: any, body: any): Promise<any> {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(
      API_URLS_LEGACY.edit_analytics_report_widget,
      JSON.parse(input)
    );
    url = url.replace(
      new RegExp(`:${appVariables.businessTagID}`, "g"),
      this.workspaceInstance?.businessTagId
    );
    return this.handleRequest("put", url, JSON.parse(body), true);
  }

  async downloadDossier(url: string) {
    return this.handleRequest("get", url);
  }

  async getSubmissionAll(
    formId: any,
    skip: any,
    limit: any,
    sort: any,
    elementFilter: any,
    filters: any,
    filterOperator: any = null,
    elementsProjectionLabels: any[] = []
  ) {
    const body: any = {
      skip: skip,
      limit: limit,
      sort: sort,
      elementsFilter: elementFilter,
      filter: filters,
      filterOperator: filterOperator,
    };
    if (elementsProjectionLabels.length > 0) {
      body.elementsProjection = { labels: elementsProjectionLabels };
    }
    let url = API_URLS.submissiog_rpc_all;
    url = url.replace(
      new RegExp(`:${appVariables.submissionTagId}`, "g"),
      formId
    );
    return this.handleRequest("post", url, body, true);
  }

  async updateSubmission(formId: string, body: string) {
    let url = createApiUrl(API_URLS.update_submission, { id: formId });
    return this.handleRequest("put", url, JSON.parse(body), true);
  }

  async getAuthData() {
    return this.handleRequest(
      "get",
      API_URLS_LEGACY.authData,
      undefined,
      false
    );
  }

  async getUserGroupList(body: any): Promise<Form> {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.get_user_list, {});
    url = url.replace(
      new RegExp(`:${appVariables.businessTagID}`, "g"),
      this.workspaceInstance?.businessTagId
    );
    return this.handleRequest("post", url, JSON.parse(body));
  }

  async addDashboard(body: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.add_dashboard);
    return this.handleRequest("post", url, JSON.parse(body), false);
  }

  async editDashboard(reportId: any, body: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.edit_dashboard);
    url = url.replace(
      new RegExp(`:${appVariables.reportTagId}`, "g"),
      reportId
    )
    return this.handleRequest("put", url, JSON.parse(body), false);
  }

  async editDashboardSequence(body: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const url = createApiUrl(API_URLS_LEGACY.edit_dashboard_sequence);
    return this.handleRequest("put", url, typeof body === "string" ? JSON.parse(body) : body, false);
  }

  async deleteDashboard(reportId: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.delete_dashboard);
    url = url.replace(
      new RegExp(`:${appVariables.reportTagId}`, "g"),
      reportId
    )
    return this.handleRequest("DELETE", url, undefined, false);
  }

  async getSingleWidget(WidgetID: string): Promise<Form> {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.get_single_widget, { WidgetID });
    url = url.replace(
      new RegExp(`:${appVariables.widgetId}`, "g"),
      WidgetID
    );
    return this.handleRequest("get", url, undefined, false);
  }

  async addWidget(body: any, reportId: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.add_widget);
    url = url.replace(
      new RegExp(`:${appVariables.reportTagId}`, "g"),
      reportId
    );
    return this.handleRequest("post", url, JSON.parse(body), false);
  }

  async bulkaddWidget(body: any, reportId: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.bulk_add_widget);
    url = url.replace(
      new RegExp(`:${appVariables.reportTagId}`, "g"),
      reportId
    );
    return this.handleRequest("post", url, JSON.parse(body), false);
  }
  async deleteWidget(body: any, widgetId: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.delete_widget);
    url = url.replace(
      new RegExp(`:${appVariables.widgetId}`, "g"),
      widgetId
    );
    return this.handleRequest("post", url, JSON.parse(body), false);
  }
  async updateWidget(body: any, widgetId: any, reportId: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.update_widget);
    url = url.replace(
      new RegExp(`:${appVariables.widgetId}`, "g"),
      widgetId
    );
    url = url.replace(
      new RegExp(`:${appVariables.reportTagId}`, "g"),
      reportId
    );
    return this.handleRequest("post", url, JSON.parse(body), false);
  }

  async editWidget(body: any, widgetId: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.edit_widget);
    url = url.replace(
      new RegExp(`:${appVariables.widgetId}`, "g"),
      widgetId
    );
    return this.handleRequest("put", url, JSON.parse(body), false);
  }

  // -------------------------------------------------------------------------
  // Databases — Legacy API
  // -------------------------------------------------------------------------

  async dbGetMasterForms() {
    const filter = JSON.stringify([{ operator: '=', value: 'MASTER', column: 'FormType' }]);
    const url = `${API_URLS_LEGACY.db_get_forms_lite}?filter=${encodeURIComponent(filter)}`;
    return this.handleRequest("get", url, undefined, false);
  }

  async dbGetFormLite(formId: string | number, filter?: Record<string, any>) {
    let url = createApiUrl(API_URLS_LEGACY.db_get_form_lite, { formId });
    if (filter) url += `?filter=${encodeURIComponent(JSON.stringify(filter))}`;
    return this.handleRequest("get", url, undefined, false);
  }

  async dbGetAllSubmissionsLite(formId: string | number, filter: any[], limit: number, offset: number, globalSearchBody: any[]) {
    const combined = [...filter, { operator: '=', value: formId, column: 'FormID' }, ...globalSearchBody];
    const pagination = JSON.stringify({ limit, offset });
    const url = `${API_URLS_LEGACY.db_get_submissions_lite}?pagination=${encodeURIComponent(pagination)}&filter=${encodeURIComponent(JSON.stringify(combined))}`;
    return this.handleRequest("get", url, undefined, false);
  }

  async dbGetAllUploads(formId: string | number) {
    const url = createApiUrl(API_URLS_LEGACY.db_get_bulk_uploads, { resourceId: formId });
    return this.handleRequest("get", url, undefined, false);
  }

  async dbGetAllDownloads(formId: string | number) {
    const url = createApiUrl(API_URLS_LEGACY.db_get_bulk_downloads, { resourceId: formId });
    return this.handleRequest("get", url, undefined, false);
  }

  async dbBulkDownload(formId: string | number, formSubmissionIds: any[]) {
    const url = createApiUrl(API_URLS_LEGACY.db_bulk_export, { formId });
    return this.handleRequest("post", url, { FormSubmissionIDs: formSubmissionIds }, true);
  }

  async dbDeleteSubmissions(formId: string | number, formSubmissionIds: any[]) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.db_delete_submissions, { formId });
    url = url.replace(`:${appVariables.businessTagID}`, this.workspaceInstance.businessTagId);
    return this.handleRequest("post", url, { FormSubmissionIDs: formSubmissionIds }, false);
  }

  async dbDeleteAllSubmissions(formId: string | number) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.db_delete_all_submissions, { formId });
    url = url.replace(`:${appVariables.businessTagID}`, this.workspaceInstance.businessTagId);
    return this.handleRequest("delete", url, undefined, true);
  }

  async dbSendDownloadSummary(formId: string | number, jobId: string, body: any) {
    const url = createApiUrl(API_URLS_LEGACY.db_send_download_summary, { resourceId: formId, jobId });
    return this.handleRequest("post", url, body, true);
  }

  async dbSingleSubmissionDownload(formSubmissionId: string | number) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.db_single_submission_download, { formSubmissionId });
    url = url.replace(`:${appVariables.businessTagID}`, this.workspaceInstance.businessTagId);
    return this.handleRequest("get", url, undefined, true);
  }

  async dbCreateFormLegacy(data: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.db_create_form_legacy);
    url = url.replace(`:${appVariables.businessTagID}`, this.workspaceInstance.businessTagId);
    return this.handleRequest("post", url, data, true);
  }

  async dbPutFormDetails(formId: string | number, body: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    let url = createApiUrl(API_URLS_LEGACY.db_put_form_details, { formId });
    url = url.replace(`:${appVariables.businessTagID}`, this.workspaceInstance.businessTagId);
    return this.handleRequest("put", url, body, true);
  }

  private async postMultipart(url: string, formData: FormData, fallbackMessage: string) {
    // Legacy /rest endpoints authenticate with the `jwt` header set by
    // getHeaders(false); the Bearer variant is only accepted by Bifrost.
    // Content-Type is left unset so the browser adds the multipart boundary.
    const headers = await this.getHeaders(false);
    let response;
    try {
      response = await this.httpClient.request({ method: "post", url, data: formData, headers });
    } catch (error: any) {
      const resData = error?.response?.data;
      throw new Error(
        resData?.message ??
          resData?.error_message ??
          (typeof resData?.error === "string" ? resData.error : null) ??
          error?.message ??
          fallbackMessage
      );
    }
    if (response.status === 200 || response.status === 201) return response.data;
    throw new Error(response.data?.message ?? response.data?.error_message ?? fallbackMessage);
  }

  async dbFileUpload(formId: number, formData: FormData) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const btId = this.workspaceInstance.businessTagId;
    let url = createApiUrl(API_URLS_LEGACY.db_file_upload);
    url = url.replace(new RegExp(`:${appVariables.businessTagID}`, "g"), btId);
    return this.postMultipart(url, formData, "File upload failed");
  }

  async dbBulkUploadLegacy(formId: string | number, formData: FormData) {
    const url = createApiUrl(API_URLS_LEGACY.db_bulk_upload, { formId });
    return this.postMultipart(url, formData, "Bulk upload failed");
  }

  // -------------------------------------------------------------------------
  // Databases — New (Bifrost) API
  // -------------------------------------------------------------------------

  async dbGetAllForms(query: { skip: number; limit: number; sort: any; filter: any[]; filterOperator: string | null }) {
    return this.handleRequest("post", API_URLS.db_create_form.replace('/forms', '/forms/find/all'), query, true);
  }

  async dbCreateForm(data: any) {
    return this.handleRequest("post", API_URLS.db_create_form, data, true);
  }

  async dbUpdateForm(data: any, enableRetrofit = false) {
    const url = `${API_URLS.db_update_form}?enableRetrofit=${enableRetrofit}`;
    return this.handleRequest("put", url, data, true);
  }

  async dbDeleteSubmissionsGrpc(formId: string | number, submissionIds: any[], isTruncate = false) {
    return this.handleRequest("post", API_URLS.db_delete_submissions_grpc, { formId, submissionIds, isTruncate }, true);
  }

  async dbDeleteForm(formId: string | number) {
    const url = createApiUrl(API_URLS.db_delete_form, { id: formId });
    return this.handleRequest("delete", url, undefined, true);
  }

  // -------------------------------------------------------------------------
  // Automations
  // -------------------------------------------------------------------------

  /** GET /api/v1/automations - every automation on the workspace. */
  async getAutomations() {
    return this.handleRequest("get", API_URLS.automations_all, undefined, true);
  }

  /** POST /api/v1/automations/execute/:id - runs an automation and waits for its result. */
  async executeAutomation(automationId: string | number, body: any = {}) {
    const url = createApiUrl(API_URLS.automations_execute, { id: automationId });
    return this.handleRequest("post", url, body, true);
  }

 
  async getZappForms(
    zappId: string | number,
    type: string | null = "MASTER",
    skip = 0,
    limit = 1000
  ) {
    const filter: any[] = [
      { name: "zappId", arr_value: [String(zappId)], operator: "in" },
    ];
    if (type) filter.push({ name: "type", value: type, operator: "eq" });
    return this.handleRequest(
      "post",
      API_URLS.fetch_all_forms,
      { skip, limit, sort: { field: "title", order: 1 }, filter, filterOperator: "$and" },
      true
    );
  }

  async dbGetBulkExport(formId: string | number, exportType: 'csv' | 'xlsx'): Promise<Blob> {
    const url = createApiUrl(API_URLS.db_bulk_export_grpc, { id: formId, type: exportType });
    const headers = await this.getHeaders(true);
    const contentType = exportType === 'csv'
      ? 'application/zip'
      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    try {
      const response = await this.httpClient.request({
        method: "post",
        url,
        data: {},
        headers: { ...headers, 'Content-Type': contentType, Accept: contentType },
        responseType: 'blob',
      });
      return response.data as Blob;
    } catch {
      throw new Error("Export failed");
    }
  }

  async dbPostBulkImport(formId: string | number, filePathUrl: string) {
    const url = createApiUrl(API_URLS.db_bulk_import, { id: formId });
    return this.handleRequest("post", url, { fileUrl: filePathUrl }, true);
  }

  async dbGetDataSyncDetails(id: number, onlyCountReq: boolean, skip: number, limit: number) {
    const url = createApiUrl(API_URLS.db_data_sync_single, { id, onlyCountReq: String(onlyCountReq) }, null, { skip, limit });
    return this.handleRequest("get", url, undefined, true);
  }

  async dbGetAllDataSync(skip: number, limit: number, filter: any[], filterOperator: string | null) {
    return this.handleRequest("post", API_URLS.db_data_sync_all, { skip, limit, filter, filterOperator }, true);
  }

  // -------------------------------------------------------------------------
  // Tasks API
  // -------------------------------------------------------------------------

  /** Fetch tasks via Elasticsearch/analytics (primary method used by tasks page) */
  async getAnalyticsTasks(query: any) {
    return this.handleRequest("post", TASK_API_URLS.get_analytics_tasks, query, true);
  }

  /** Get paginated tasks list (legacy) */
  async getTasks(filterObj: any = {}, pageObj: any = { limit: 500, offset: 0 }, showAdhocOnly = false) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const filter = encodeURIComponent(JSON.stringify(filterObj));
    const page = encodeURIComponent(JSON.stringify(pageObj));
    let url = createApiUrl(TASK_API_URLS_LEGACY.get_tasks, { businessTagId: this.workspaceInstance.businessTagId });
    url += `?show_adhoc_only=${showAdhocOnly}&filter=${filter}&page=${page}`;
    return this.handleRequest("get", url, undefined, false);
  }

  /** Get a single task by ID (legacy) */
  async getSingleTask(taskId: number | string) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const url = createApiUrl(TASK_API_URLS_LEGACY.get_single_task, {
      businessTagId: this.workspaceInstance.businessTagId,
      taskId,
    });
    return this.handleRequest("get", url, undefined, false);
  }

  /** Get all tasks (legacy, up to limit) */
  async getAllTasks(pagination: any = { limit: 1000, offset: 0 }) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const page = encodeURIComponent(JSON.stringify(pagination));
    let url = createApiUrl(TASK_API_URLS_LEGACY.get_all_tasks, { businessTagId: this.workspaceInstance.businessTagId });
    url += `?page=${page}`;
    return this.handleRequest("get", url, undefined, false);
  }

  /** Edit a single task (status, assignee, escalation, etc.) */
  async editTask(body: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const url = createApiUrl(TASK_API_URLS_LEGACY.edit_task, { businessTagId: this.workspaceInstance.businessTagId });
    return this.handleRequest("post", url, body, true);
  }

  /** Bulk-edit multiple tasks */
  async editBulkTasks(body: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const url = createApiUrl(TASK_API_URLS_LEGACY.edit_bulk_tasks, { businessTagId: this.workspaceInstance.businessTagId });
    return this.handleRequest("post", url, body, true);
  }

  /**
   * Create an ad-hoc task. Body as zvolv-web sends it: { Title, Description, form_id, WorkflowTypeID | WorkflowID,
   * StartDate, Duration (Start + Duration — never Start + End + Duration), UserGroupIDLevel1..3, MidgardSubmissionID
   * (the record already saved on a new-framework form) }. Legacy (jwt) headers: works from a local dev origin too.
   */
  async createAdhocTask(body: any) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const url = createApiUrl(TASK_API_URLS_LEGACY.create_adhoc_task, { businessTagId: this.workspaceInstance.businessTagId });
    return this.handleRequest("post", url, body, false);
  }

  /** zvolv-web: after the record of an ADHOC task on a new-framework form is submitted (not a draft), move the task on. */
  async adhocTaskStatusChange(workflowId: number | string, taskId: number | string, midgardSubmissionId: string) {
    const url = createApiUrl(TASK_API_URLS_LEGACY.adhoc_status_change, { WorkflowID: workflowId, TaskID: taskId, MidgardSubmissionID: midgardSubmissionId });
    return this.handleRequest("post", url, {}, false);
  }

  /** The tasks of one workflow (project); `filter` e.g. { stageCodes: ["S1"] } for dependencies. */
  async getWorkflowTasks(workflowId: number | string, filter: any = {}) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const url = createApiUrl(TASK_API_URLS_LEGACY.workflow_tasks, { businessTagId: this.workspaceInstance.businessTagId, WorkflowID: workflowId });
    return this.handleRequest("get", `${url}?filter=${encodeURIComponent(JSON.stringify(filter))}`, undefined, false);
  }

  /** User groups matching a text (assignee / escalation pickers): elements[{ select: UserGroupID, title, … }]. */
  async searchUserGroups(searchQuery: string) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const url = createApiUrl(TASK_API_URLS_LEGACY.usergroup_autosearch, { businessTagId: this.workspaceInstance.businessTagId });
    return this.handleRequest("post", url, { searchQuery }, false);
  }

  /** The workspace's legacy forms of a type (e.g. "MASTER") — with getAllNewForms, the forms a task can be created on. */
  async getFormsOfType(formType: string) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const url = createApiUrl(TASK_API_URLS_LEGACY.forms_of_type, { businessTagId: this.workspaceInstance.businessTagId, FormType: formType });
    return this.handleRequest("get", url, undefined, false);
  }

  /** A new-engine task by UUID. */
  async getValkyrieTask(taskUuid: string) {
    const url = createApiUrl(VALKYRIE_TASK_API_URLS.get_task, { taskId: taskUuid });
    return this.handleRequest("get", url, undefined, false);
  }

  /** Change a new-engine task's status (e.g. "ON_HOLD"). */
  async editValkyrieTask(taskUuid: string, status: string) {
    return this.handleRequest("put", VALKYRIE_TASK_API_URLS.edit_task, { uuid: taskUuid, status: String(status).toUpperCase().replace(/\s+/g, "_") }, true);
  }

  /** The form a record (submission) belongs to — a task carries only its record's id. */
  async getSubmissionFormId(submissionId: string): Promise<string> {
    const data: any = await this.getSingleSubmission(submissionId);
    const d = data?.data ?? data;
    const raw = d?.elements?.[0] ?? d;
    return String(raw?.formId ?? raw?.FormID ?? raw?.form_id ?? d?.formId ?? "");
  }

  async invokeTriggers(triggerId: string, body: any) {
    const url = createApiUrl(API_URLS.invoke_triggers, { id: triggerId });
    return this.handleRequest("post", url, body, true);
  }

  async invokeNuclioAutomation(automationName: string, body: any) {
    const url = `${API_URLS.invoke_nuclio_automation}?functionName=${encodeURIComponent(automationName)}`;
    return this.handleRequest("post", url, body, true);
  }

  async invokeAgent(body: any, flowId?: string, agentId?: string) {
    const url = createBifrostUrl(API_URLS.invoke_agent, {
      flow_id: flowId,
      agent_id: agentId,
    });
    return this.handleRequest("post", url, body, true);
  }

  async getSubmissionHistory(formSubmissionId: string, body: any = {}) {
    const url = createApiUrl(API_URLS.submission_history, { formSubmissionId });
    return this.handleRequest("post", url, body, true);
  }

  /**
   * Creates and/or updates many records in one go — the supported path for bulk
   * writes (zvolv-web's sheet/table widget uses it). Don't call
   * /api/v1/submissions/batch by hand.
   *
   * Body: { operations: [
   *   { operation: "CREATE", formId, elements },
   *   { operation: "UPDATE", formId, submissionId, elements },
   * ] }  — `elements` is the same array a single submission sends.
   *
   * Sent in chunks of 100 operations (one request each, in order). Resolves with the
   * ids of every created/updated record. On a server error it throws a
   * BatchSubmissionError whose `operationIndex` (0-based, across all chunks) points at
   * the operation the server refused, when the server says which one.
   *
   * Passing the raw `{ operations }` body still works.
   */
  async batchSubmission(
    body: { operations: BatchOperation[] } | BatchOperation[],
    skipSyncRequest = true
  ): Promise<BatchSubmissionResult> {
    const operations: BatchOperation[] = Array.isArray(body) ? body : body?.operations ?? [];
    if (!Array.isArray(operations) || operations.length === 0) {
      throw new Error("batchSubmission: at least one operation is required");
    }
    operations.forEach((op, i) => {
      if (!op || (op.operation !== "CREATE" && op.operation !== "UPDATE")) {
        throw new Error(`batchSubmission: operation ${i} must be "CREATE" or "UPDATE"`);
      }
      if (!op.formId) throw new Error(`batchSubmission: operation ${i} has no formId`);
      if (op.operation === "UPDATE" && !op.submissionId) {
        throw new Error(`batchSubmission: UPDATE operation ${i} has no submissionId`);
      }
    });

    let url = API_URLS.batch_submission;
    if (skipSyncRequest) url += `?skipSyncRequest=${skipSyncRequest}`;

    const submissionIds: string[] = [];
    for (let start = 0; start < operations.length; start += BATCH_SUBMISSION_CHUNK) {
      const chunk = operations.slice(start, start + BATCH_SUBMISSION_CHUNK);
      let data: any;
      try {
        data = await this.handleRequest("post", url, { operations: chunk }, true);
      } catch (e: any) {
        throw BatchSubmissionError.fromServerMessage(String(e?.message ?? e), start, submissionIds);
      }
      const ids = data?.submissionIds ?? data?.data?.submissionIds ?? [];
      if (Array.isArray(ids)) {
        for (const id of ids) if (!submissionIds.includes(String(id))) submissionIds.push(String(id));
      }
    }
    return { submissionIds };
  }

  /**
   * Uploads one file to the media API (POST /api/v1/media/upload, field "file").
   *
   * Contract:
   * - `input` is a File/Blob, or a FormData that already holds it under "file".
   * - Progress comes from the browser's own XHR upload `progress` events (axios
   *   onUploadProgress) — no shims. `onProgress` gets { loaded, total, percent }.
   * - Resolves only after the request's `load` with `error: false` AND a mediaKey;
   *   `data` is the object to store in the file field, `url`/`previewUrl` point at it.
   * - Rejects with the server's own message otherwise (blocked type, size, auth…), or
   *   with an "aborted" error when `signal` fires. Don't retry a rejection blindly.
   * - Blocked extensions (BLOCKED_UPLOAD_EXTENSIONS, incl. .zip) are refused before
   *   anything is sent.
   *
   * The old call shape `mediaUpload(formData, zappId)` still works.
   */
  async mediaUpload(
    input: File | Blob | FormData,
    options?: string | MediaUploadOptions
  ): Promise<MediaUploadResult> {
    const opts: MediaUploadOptions =
      typeof options === "string" || typeof options === "number"
        ? { zappId: options }
        : options ?? {};

    let formData: FormData;
    let file: any;
    if (typeof FormData !== "undefined" && input instanceof FormData) {
      formData = input;
      file = typeof formData.get === "function" ? formData.get("file") : null;
    } else {
      file = input;
      formData = new FormData();
      formData.append("file", input as Blob, (input as any)?.name ?? "file");
    }
    const fileName: string = file?.name ?? "";
    if (!opts.skipExtensionCheck && isBlockedUpload(fileName)) {
      throw new Error(`Cannot upload files with the extension .${fileExtension(fileName)}`);
    }
    const fileSize = Number(file?.size ?? 0);

    let url: string = API_URLS.media_upload;
    if (opts.zappId !== undefined && opts.zappId !== null && opts.zappId !== "") {
      url += `?zapid=${encodeURIComponent(String(opts.zappId))}`;
    }
    // No Content-Type: axios drops its JSON default for FormData and the browser adds
    // multipart/form-data with the boundary.
    const headers = await this.getHeaders(true);

    let response: any;
    try {
      response = await this.httpClient.request({
        method: "post",
        url,
        data: formData,
        headers,
        signal: opts.signal,
        onUploadProgress: opts.onProgress
          ? (e: any) => {
              const total = Number(e?.total || fileSize || 0);
              const loaded = Number(e?.loaded || 0);
              const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
              try { opts.onProgress!({ loaded, total, percent }); } catch { /* caller's handler */ }
            }
          : undefined,
      });
    } catch (error: any) {
      if (error?.code === "ERR_CANCELED" || error?.name === "CanceledError" || error?.name === "AbortError") {
        const aborted = new Error("Upload aborted");
        (aborted as any).name = "AbortError";
        throw aborted;
      }
      const resData = error?.response?.data;
      throw new Error(
        resData?.message ??
          resData?.error_message ??
          (typeof resData?.error === "string" ? resData.error : null) ??
          error?.message ??
          "Media upload failed"
      );
    }

    const body = response?.data ?? {};
    if (!(response.status === 200 || response.status === 201) || body.error) {
      throw new Error(
        body?.message ?? body?.error_message ?? (typeof body?.error === "string" ? body.error : null) ?? "Media upload failed"
      );
    }
    const data: UploadedMedia = body.data ?? body;
    const mediaKey = String(data?.mediaKey ?? "");
    if (!mediaKey) {
      throw new Error("Upload finished but the server returned no mediaKey");
    }
    const build = this.mediaUrlBuilder;
    return {
      error: false,
      message: body.message,
      data,
      mediaKey,
      url: build ? build(mediaKey, { withToken: false }) : "",
      previewUrl: build ? build(mediaKey) : "",
    };
  }

  /**
   * The user groups (roles) a user belongs to, from the USERGROUPS search index —
   * so an app never writes this Elasticsearch query itself.
   * Defaults to the signed-in user. Cached per user for the client's lifetime;
   * pass `refresh: true` to reload.
   */
  async getUserGroupsForUser(
    userId?: number | string | null,
    opts: { refresh?: boolean; size?: number } = {}
  ): Promise<UserGroupMembership[]> {
    const id = Number(userId ?? this.auth?.session?.userId);
    if (!Number.isFinite(id) || id <= 0) return [];
    if (!opts.refresh && this.membershipCache.has(id)) return this.membershipCache.get(id)!;

    const domain = this.workspaceInstance?.businessDomain;
    const query: any = {
      query: {
        bool: {
          filter: domain ? { term: { _routing: domain } } : undefined,
          must: [{ terms: { "userInfo.userID": [id] } }],
        },
      },
      from: 0,
      size: opts.size ?? 500,
      track_total_hits: true,
    };
    if (!domain) delete query.query.bool.filter;
    const payload = { ...USERGROUPS_INDEX, query };

    const pending = this.handleRequest("post", API_URLS.elastic_search, payload, true)
      .then((res: any) => {
        const rows: any[] = res?.elements ?? res?.data?.elements ?? (Array.isArray(res) ? res : []);
        const out: UserGroupMembership[] = [];
        const seen = new Set<number>();
        for (const r of rows) {
          const src = r?._source ?? r;
          const groupId = Number(src?.groupID ?? src?.groupId ?? src?.GroupID);
          if (!Number.isFinite(groupId) || seen.has(groupId)) continue;
          seen.add(groupId);
          out.push({ groupId, title: String(src?.title ?? src?.Title ?? "") });
        }
        return out;
      })
      .catch((e: any) => {
        this.membershipCache.delete(id);
        throw e;
      });
    this.membershipCache.set(id, pending);
    return pending;
  }

  /** Forget cached memberships (e.g. after an admin changes a user's roles). */
  clearUserGroupCache(): void {
    this.membershipCache.clear();
  }

  async getSingleSubmission(submissionId: string) {
    if (isLegacyId(submissionId)) {
      const url = createApiUrl(API_URLS_LEGACY.db_get_submissions_lite, undefined, { id: submissionId });
      const response = await this.httpClient.request({
        method: "get",
        url,
        headers: await this.getHeaders(false),
      });
      return response.data?.data ?? response.data;
    }
    const url = createApiUrl(API_URLS.single_submission, { id: submissionId });
    const response = await this.httpClient.request({
      method: "get",
      url,
      headers: await this.getHeaders(true),
    });
    return response.data?.data ?? response.data;
  }

  /**
   * Fetch the saved draft (if any) for a submission. Mirrors Angular's
   * znFormService.getSubmissionDraft used by z-form.component.ts:getDraftValues.
   */
  async getSubmissionDraft(submissionId: string) {
    const url = createApiUrl(API_URLS.submission_draft_get, { submissionId });
    return this.handleRequest("get", url, undefined, true);
  }

  /**
   * Persist a draft for a submission. Mirrors Angular's
   * znFormService.postSubmissionDraft.
   * `body` shape: `{ submissionId?: string|null, elements: [{elementId, value}, ...] }`
   */
  async postSubmissionDraft(body: any) {
    return this.handleRequest("post", API_URLS.submission_draft_post, body, true);
  }

  /**
   * Fetch the greyfell-variant form definition for the given form ID. Mirrors
   * Angular's znFormService.getFormGreyfell used by FORM_SEARCH `dataSource.allowVersion2`.
   */
  async getFormGreyfell(formId: string) {
    const url = createApiUrl(API_URLS.form_greyfell, { formId });
    return this.handleRequest("get", url, undefined, true);
  }

  /**
   * Returns the caller's client info (currently just their public IP). Used to
   * auto-fill INPUT_SHORT_TEXT fields with subType `INPUT_IP`.
   *
   * Backend may not provide this — caller should treat failure as "Unknown".
   */
  async getClientInfo() {
    return this.handleRequest("get", API_URLS.client_info, undefined, false);
  }

  /**
   * Fetch the full organisation web config (branding/theme) for a domain.
   * Same endpoint workspace.init() uses, but returns the raw config object
   * (PRIMARY_COLOR, LOGO_URL, FAVICON_URL, LOGO_TEXT, WEB_THEME, …) so the
   * dashboard can hydrate its theme editor from the server.
   */
  async getOrgConfig(domain?: string) {
    const sub = domain || this.workspaceInstance?.businessDomain || "";
    const url = `${API_URLS_LEGACY.workspace}/${sub}`;
    return this.handleRequest("get", url, undefined, false);
  }

  async getOrgSettings() {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const url = createApiUrl(API_URLS_LEGACY.org_settings_forui, {
      [appVariables.businessTagID]: this.workspaceInstance.businessTagId,
    });
    const data = await this.handleRequest("get", url, undefined, false);
    return data?.OrgSettings ?? null;
  }

  async saveOrgSettings(settings: Record<string, any>) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const url = createApiUrl(API_URLS_LEGACY.org_settings_forui, {
      [appVariables.businessTagID]: this.workspaceInstance.businessTagId,
    });
    return this.handleRequest("put", url, { OrgSettings: settings }, false);
  }

  static readonly ORG_THEME_KEY = "org";

  private static parseTheme(raw: any) {
    if (raw == null) return null;
    try {
      return typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      return null;
    }
  }

  async getThemeMap(): Promise<Record<string, any>> {
    const settings = await this.getOrgSettings();
    const raw = WorkflowModule.parseTheme(settings?.Theme);
    if (raw == null || typeof raw !== "object") return {};
    if ("light" in raw || "dark" in raw) {
      return { [WorkflowModule.ORG_THEME_KEY]: raw };
    }
    return raw;
  }

  /** Workspace-wide theme (`Theme.org`). */
  async getThemeConfig() {
    const map = await this.getThemeMap();
    return map[WorkflowModule.ORG_THEME_KEY] ?? null;
  }

  private async saveThemeScope(scopeKey: string, themeConfig: any) {
    const payload = WorkflowModule.parseTheme(themeConfig) ?? {};
    let current: Record<string, any> = {};
    try {
      current = await this.getThemeMap();
    } catch {
      // A workspace with no settings yet reads as empty rather than failing.
      current = {};
    }
    return this.saveOrgSettings({
      Theme: { ...current, [String(scopeKey)]: payload },
    });
  }

  async saveThemeConfig(themeConfig: any) {
    return this.saveThemeScope(WorkflowModule.ORG_THEME_KEY, themeConfig);
  }

  /** One zapp's theme, via the dedicated per-zapp endpoint. */
  async getZappTheme(zappId: string | number) {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const id = String(zappId);
    const url = createApiUrl(API_URLS_LEGACY.org_settings_forui_zapp_theme, {
      [appVariables.businessTagID]: this.workspaceInstance.businessTagId,
      zappId: id,
    });
    const data = await this.handleRequest("get", url, undefined, false);
    // The endpoint may answer with the bare theme or with the same OrgSettings
    // envelope the collection GET returns — accept either.
    const scoped =
      data?.OrgSettings?.Theme?.[id] ??
      data?.Theme?.[id] ??
      data?.OrgSettings?.Theme ??
      data?.Theme ??
      data;
    return WorkflowModule.parseTheme(scoped);
  }

  async saveZappTheme(zappId: string | number, themeConfig: any) {
    return this.saveThemeScope(String(zappId), themeConfig);
  }

  /** Drop a zapp's overrides so it falls back to the workspace theme. */
  async deleteZappTheme(zappId: string | number) {
    let current: Record<string, any> = {};
    try {
      current = await this.getThemeMap();
    } catch {
      current = {};
    }
    const next = { ...current };
    delete next[String(zappId)];
    return this.saveOrgSettings({ Theme: next });
  }

  async uploadBrandingAsset(file: File | Blob, fileName?: string): Promise<string> {
    if (!this.workspaceInstance) throw new Error("Workspace not initialized");
    const name = fileName || (file as File)?.name || "asset";
    const formData = new FormData();
    formData.append("file", file, name);
    formData.append("logo", file, name);
    formData.append("is_permanent", "true");

    const btId = this.workspaceInstance.businessTagId;
    let url = createApiUrl(API_URLS_LEGACY.db_file_upload);
    url = url.replace(new RegExp(`:${appVariables.businessTagID}`, "g"), btId);

    const data = await this.postMultipart(url, formData, "Asset upload failed");
    const uploaded =
      data?.data?.file_url?.url ?? data?.file_url?.url ?? data?.data?.url ?? data?.url;
    if (!uploaded) throw new Error("Upload succeeded but no file URL was returned");
    return String(uploaded);
  }

  async getBranding() {
    const settings = await this.getOrgSettings();
    if (!settings) return null;
    const bg = settings.BackgroundImg;
    return {
      logoUrl: settings.LogoUrl ?? null,
      alignment: settings.Alignment ?? null,
      // The settings page stores either the bare URL or a media descriptor.
      backgroundUrl: (typeof bg === "string" ? bg : bg?.media) ?? null,
    };
  }

  async saveBranding(branding: {
    logoUrl?: string | null;
    alignment?: string | null;
    backgroundUrl?: string | null;
  }) {
    const payload: Record<string, any> = {};
    if (branding.logoUrl !== undefined) payload.LogoUrl = branding.logoUrl;
    if (branding.alignment !== undefined) payload.Alignment = branding.alignment;
    if (branding.backgroundUrl !== undefined) {
      payload.BackgroundImg = branding.backgroundUrl;
    }
    if (Object.keys(payload).length === 0) return null;
    return this.saveOrgSettings(payload);
  }
}

export default WorkflowModule;
