import { Connector, DeliveryContext, DeliveryError, ExecuteResult, PendingCreate, Plan, Sensitive, SensitiveNeed } from "../delivery";
import { ClearviewClient, ClearviewError } from "./client";
import { MapperConfig, DEFAULT_MAPPER_CONFIG, plan as planFor, redactForHash, redactForStore, sensitiveNeeds } from "./mapper";
import { foldName, sameName } from "../names";
export { foldName, sameName };                      // moved to ../names; re-exported for existing imports

/*
  Executes a mapper Plan against Clearview: resolves the "$lookup" placeholders with GETs, checks idempotency before
  every write (GET first), and classifies failures for the runner:
    network / timeout / 429 / 5xx -> retry   400 / 422 -> dead   employee not in Clearview -> waiting   401 / 403 -> abort.
  Log lines carry ids and Clearview messages only.
*/

/*
  Every read about an EXISTING employee goes through ClearviewReads (the "Get Employees from CLEARVIEW" product, billed
  separately): if that product is dropped, this seam is replaced by xref-tracked ids and the write calls stay as they are.
  Lookups that belong to the "Post New Hires" product (organization/stores, job, filecontrol, import status) stay direct.
*/
export interface ClearviewReads {
  employeeByExternalId(company: string, externalId: string): Promise<any | null>;
  employeeByNumber(company: string, employeeNumber: string): Promise<any | null>;
  employee(company: string, employeeId: number): Promise<any>;
  jobs(company: string, employeeId: number, includeInactive: boolean): Promise<any[]>;
  storeAssignments(company: string, employeeId: number, includeInactive: boolean): Promise<any[]>;
  organizationEmployees(company: string, includeInactive: boolean): Promise<any>;
  terminationReasons(company: string): Promise<any[]>;
}

/** ClearviewReads over the API (the Get Employees product). */
export class ClearviewApiReads implements ClearviewReads {
  constructor(private client: ClearviewClient) {}
  employeeByExternalId(company: string, externalId: string) { return this.client.getOrNull(company, `/employee/externalId/${encodeURIComponent(externalId)}`); }
  employeeByNumber(company: string, employeeNumber: string) { return this.client.getOrNull(company, `/employee/employeeNumber/${encodeURIComponent(employeeNumber)}`); }
  employee(company: string, employeeId: number) { return this.client.get(company, `/employee/${employeeId}`); }
  async jobs(company: string, employeeId: number, includeInactive: boolean) { return (await this.client.get(company, `/employeeJob/${employeeId}`, { includeInactiveJobs: includeInactive })) ?? []; }
  async storeAssignments(company: string, employeeId: number, includeInactive: boolean) { return (await this.client.get(company, `/employeeStoreAssignment/${employeeId}`, { includeInactiveStoreAssignment: includeInactive })) ?? []; }
  organizationEmployees(company: string, includeInactive: boolean) { return this.client.get(company, "/organization/employees", { includeInactiveEmployee: includeInactive }); }
  async terminationReasons(company: string) { return (await this.client.get(company, "/terminationReason")) ?? []; }
}

const isActive = (status: unknown) => /^a/i.test(String(status ?? ""));
/** Clearview job records carry the flag as `primaryJob` (seen live 2026-11-24: jobId, jobCode, name, jobStatus, primaryJob, payRates). */
const isPrimary = (job: any) => job?.primaryJob === true;
const stdOf = (detail: any) => detail?.standardInformation ?? detail ?? {};
const idOf = (detail: any): number | null => { const id = Number(stdOf(detail)?.employeeId); return Number.isInteger(id) && id > 0 ? id : null; };

/*
  PATCH /employee/{id} is documented as a JSON Patch over Employee.EmployeeUpdate, a flat model: firstName, lastName,
  preferredFirstName, email, empCatCode (FullTime / PartTime) ... (Clearview's swagger at /swagger/v2/swagger.json, read
  2026-12-07). Live, Clearview answered the documented `empCatCode` with 400 "The target location specified by path
  segment 'empCatCode' was not found" (delivery 810, 2026-12-03), so what it patches is not that model. Its GET names
  the same value payAndBenefitInformation.employeeCategoryCode, and the names and email sit in standardInformation.
  Until Clearview says which names the PATCH takes, a patch refused for an unknown path is sent again with the GET's
  names. A refused patch changes nothing, and the delivery note records which spelling was accepted.
*/
const PATCH_ALTERNATES: Record<string, string[]> = {
  empCatCode: ["/payAndBenefitInformation/employeeCategoryCode", "employeeCategoryCode"],
  firstName: ["/standardInformation/firstName"], lastName: ["/standardInformation/lastName"],
  preferredFirstName: ["/standardInformation/preferredFirstName"], email: ["/standardInformation/email"]
};
const pathNotFound = (e: any) => e instanceof ClearviewError && e.status === 400 && /path segment '[^']*' was not found/i.test(e.message);
/** The patch as documented, then one copy per alternate spelling (an operation with fewer alternates keeps its last). */
export function patchVariants(ops: any[]): any[][] {
  const alternates = (o: any) => PATCH_ALTERNATES[String(o?.path ?? "")] ?? [];
  const depth = Math.max(0, ...ops.map(o => alternates(o).length));
  const out: any[][] = [ops];
  for (let i = 0; i < depth; i++)
    out.push(ops.map(o => { const a = alternates(o); return a.length ? { ...o, path: a[Math.min(i, a.length - 1)] } : o; }));
  return out;
}

export function classify(e: any): DeliveryError {
  if (e instanceof DeliveryError) return e;
  if (e instanceof ClearviewError) {
    if (e.status === 401 || e.status === 403) return new DeliveryError("abort", e.message);
    if (e.status === 400 || e.status === 422 || e.status === 404) return new DeliveryError("dead", e.message);
    return new DeliveryError("retry", e.message);
  }
  return new DeliveryError("retry", String(e?.message ?? "error"));
}

export class ClearviewConnector implements Connector {
  readonly destination = "clearview";
  private reads: ClearviewReads;
  constructor(private client: ClearviewClient, private cfg: MapperConfig = DEFAULT_MAPPER_CONFIG, private log: (m: string) => void = () => {}, reads?: ClearviewReads) {
    this.reads = reads ?? new ClearviewApiReads(client);
  }

  hasCredentials(companyId: string | null): boolean { return this.client.hasKey(companyId); }
  sensitiveNeeds(ctx: DeliveryContext): SensitiveNeed[] { return sensitiveNeeds(ctx); }
  plan(ctx: DeliveryContext, sensitive: Sensitive) { return planFor(ctx, sensitive, this.cfg); }
  redactForHash(payload: unknown) { return redactForHash(payload); }
  redactForStore(payload: unknown) { return redactForStore(payload); }

  async execute(plan: Plan, ctx: DeliveryContext): Promise<ExecuteResult> {
    const company = ctx.employment?.companyId ?? "";
    try {
      switch (plan.operation) {
        case "import": return await this.import(company, plan, ctx);
        case "rehire": return await this.rehire(company, plan, ctx);
        case "terminate": return await this.terminate(company, plan, ctx);
        case "store": return await this.store(company, plan, ctx);
        case "job": return await this.job(company, plan, ctx);
        case "pay": return await this.pay(company, plan, ctx);
        case "update": return await this.update(company, plan, ctx);
        default: throw new DeliveryError("dead", `unsupported operation ${plan.operation}`);
      }
    } catch (e) { throw classify(e); }
  }

  /** Clearview's employeeId for the delivery's employee: xref, else GET by externalId, else by employeeNumber + last name. */
  private async resolveEmployee(company: string, ctx: DeliveryContext): Promise<{ id: number; xref?: ExecuteResult["xref"] }> {
    if (ctx.xref) {
      const id = Number(ctx.xref.externalId);
      if (Number.isInteger(id) && id > 0) return { id };
    }
    const emp = ctx.employment!;
    const byExternal = await this.reads.employeeByExternalId(company, emp.employeeId);
    const id1 = idOf(byExternal);
    if (id1) return { id: id1, xref: { externalId: String(id1), source: "matched" } };
    if (emp.employeeNumber) {
      const byNumber = await this.reads.employeeByNumber(company, emp.employeeNumber);
      const id2 = idOf(byNumber);
      if (id2) {                                                           // the employee number is the key; the last name is a sanity check only
        if (!sameName(stdOf(byNumber).lastName, emp.lastName)) this.log(`employee ${emp.employeeId}: linked by employeeNumber; last name differs from Clearview (name change?)`);
        return { id: id2, xref: { externalId: String(id2), source: "matched" } };
      }
    }
    throw new DeliveryError("waiting", "employee not in Clearview yet (import not added by Payroll, or never sent)");
  }

  private async import(company: string, plan: Plan, ctx: DeliveryContext): Promise<ExecuteResult> {
    const emp = ctx.employment!;
    const existing = await this.reads.employeeByExternalId(company, emp.employeeId);
    const id = idOf(existing);
    if (id) return { responseRef: `employee:${id}`, warning: "already in Clearview: xref recorded, nothing imported", xref: { externalId: String(id), source: "matched" } };
    const number = emp.employeeNumber!;
    const status = await this.client.getOrNull<string>(company, `/employee/import/${encodeURIComponent(number)}/status`);
    const staged = typeof status === "string" ? status : (status as any)?.status ?? (status as any)?.importStatus ?? null;
    if (staged && !/rejected|notfound/i.test(String(staged))) return { responseRef: `import:${number}`, warning: `already in Clearview staging (${staged})` };
    await this.client.post(company, "/employee/import", plan.payload);
    return { responseRef: `import:${number}` };
  }

  private async rehire(company: string, plan: Plan, ctx: DeliveryContext): Promise<ExecuteResult> {
    const { id, xref } = await this.resolveEmployee(company, ctx);
    const detail = await this.reads.employee(company, id);
    const payload: any = plan.payload;
    if (isActive(stdOf(detail).status)) return { responseRef: `employee:${id}`, warning: "already active in Clearview; rehire not sent", xref };
    const termDate = detail?.terminationInformation?.terminationDate ?? null;
    if (termDate && String(payload.rehireDate) <= String(termDate).slice(0, 10))
      throw new DeliveryError("dead", `rehire date ${payload.rehireDate} is not after the Clearview termination date ${String(termDate).slice(0, 10)}`);
    await this.client.put(company, `/employeeStatus/${id}/rehire`, payload);
    return { responseRef: `rehire:${id}`, xref };
  }

  private async terminate(company: string, plan: Plan, ctx: DeliveryContext): Promise<ExecuteResult> {
    const { id, xref } = await this.resolveEmployee(company, ctx);
    const detail = await this.reads.employee(company, id);
    const payload: any = plan.payload;
    if (!isActive(stdOf(detail).status)) {
      const termDate = String(detail?.terminationInformation?.terminationDate ?? "").slice(0, 10);
      if (termDate === payload.terminationDate) return { responseRef: `terminate:${id}`, warning: "already terminated in Clearview on this date", xref };
      await this.client.put(company, `/employeeStatus/${id}/terminate`, payload);
      return { responseRef: `terminate:${id}`, warning: termDate ? `termination date changed from ${termDate}` : undefined, xref };
    }
    await this.client.post(company, `/employeeStatus/${id}/terminate`, payload);
    return { responseRef: `terminate:${id}`, xref };
  }

  private async store(company: string, plan: Plan, ctx: DeliveryContext): Promise<ExecuteResult> {
    const { id, xref } = await this.resolveEmployee(company, ctx);
    const payload: any = plan.payload;
    const list: any[] = await this.reads.storeAssignments(company, id, false);
    const open = (a: any) => !a?.endDate;
    const warnings: string[] = [];
    let responseRef: string | null = null;
    const already = list.find(a => Number(a.storeId) === Number(payload.assignment.storeId) && open(a));
    if (already) { warnings.push("store assignment already present"); responseRef = `assignment:${already.assignmentId}`; }
    else {
      const created = await this.client.post(company, `/employeeStoreAssignment/${id}`, payload.assignment);
      responseRef = `assignment:${created?.assignmentId ?? "new"}`;
    }
    if (payload.endPrevious) {
      // end only the open assignment of the store the employee left; other open assignments (shared staff) stay
      const prev = payload.endPrevious;
      const matches = (a: any) => open(a) && Number(a.storeId) !== Number(payload.assignment.storeId) &&
        ((prev.storeId !== null && prev.storeId !== undefined && Number(a.storeId) === Number(prev.storeId)) ||
         (prev.storeNumber !== null && prev.storeNumber !== undefined && Number(a.storeNumber) === Number(prev.storeNumber)));
      const previous = prev.storeId === null && prev.storeNumber === null ? [] : list.filter(matches);
      if (prev.storeId === null && prev.storeNumber === null) warnings.push(`previous store ${prev.fromStore ?? "(none)"} is not mapped; no assignment ended`);
      else if (previous.length === 0) warnings.push(`no open assignment for previous store ${prev.fromStore ?? "(none)"}; nothing ended`);
      for (const a of previous) {
        await this.client.put(company, `/employeeStoreAssignment/${id}/assignment/${a.assignmentId}`,
          { storeId: a.storeId, startDate: String(a.startDate).slice(0, 10), endDate: prev.endDate, nameOnRegister: a.employeeNameOnRegister ?? null, idOnRegister: a.idOnRegister ?? null });
      }
    }
    if (payload.reportingStoreId) {
      // Clearview has no call that changes the reporting store of an active employee: only the import and a rehire set
      // it, Employee.EmployeeUpdate does not carry it and PATCH /employee refused it (its swagger, read 2026-12-07;
      // deliveries 754 and 756). So the connector looks, and says on the delivery when someone has to change it by hand.
      try {
        const now = Number(stdOf(await this.reads.employee(company, id)).reportingStoreId);
        if (now !== Number(payload.reportingStoreId))
          warnings.push(`reporting store not changed (Clearview store id ${Number.isFinite(now) ? now : "unknown"}, should be ${payload.reportingStoreId}): the API cannot change it, change it in Clearview`);
      } catch (e: any) {
        if (e instanceof ClearviewError && (e.status === 401 || e.status === 403)) throw e;
        warnings.push("reporting store not checked: change it in Clearview if it is still the previous store");
      }
    }
    return { responseRef, warning: warnings.length ? warnings.join("; ") : undefined, xref };
  }

  private async job(company: string, plan: Plan, ctx: DeliveryContext): Promise<ExecuteResult> {
    const { id, xref } = await this.resolveEmployee(company, ctx);
    const payload: any = plan.payload;
    const jobs: any[] = await this.reads.jobs(company, id, true);
    const primary = jobs.find(j => isPrimary(j) && isActive(j.jobStatus)) ?? jobs.find(isPrimary) ?? null;
    const target = jobs.find(j => Number(j.jobCode) === Number(payload.add.jobCode) || (payload.promote.jobId && Number(j.jobId) === Number(payload.promote.jobId))) ?? null;
    if (target && primary && Number(target.jobId) === Number(primary.jobId) && isActive(target.jobStatus))
      return { responseRef: `job:${target.jobId}`, warning: "already the primary job in Clearview", xref };
    let responseRef: string;
    if (target) {
      await this.client.put(company, `/employeeJob/${id}/job/${target.jobId}`, { primaryJob: true, jobStatus: "A" });
      responseRef = `job:${target.jobId}`;
    } else {
      const pay = currentPay(primary);
      if (!(pay.payRate > 0)) throw new DeliveryError("dead", "no current primary pay rate in Clearview to carry over to the new job");
      const added = await this.client.post(company, `/employeeJob/${id}/job`,
        { ...payload.add, payTypeCode: pay.payTypeCode, payRate: pay.payRate, salaryHours: pay.payTypeCode === "S" ? 40 : null });
      const newJob = Array.isArray(added) ? added.find((j: any) => Number(j.jobCode) === Number(payload.add.jobCode)) : added;
      responseRef = `job:${newJob?.jobId ?? payload.add.jobCode}`;
    }
    if (primary && (!target || Number(primary.jobId) !== Number(target.jobId)))
      await this.client.put(company, `/employeeJob/${id}/job/${primary.jobId}`, { primaryJob: false, jobStatus: "I" });
    return { responseRef, xref };
  }

  private async pay(company: string, plan: Plan, ctx: DeliveryContext): Promise<ExecuteResult> {
    const { id, xref } = await this.resolveEmployee(company, ctx);
    const payload: any = plan.payload;
    const jobs: any[] = await this.reads.jobs(company, id, false);
    const primary = jobs.find(isPrimary) ?? null;
    if (!primary) throw new DeliveryError("dead", "no primary job in Clearview to attach the pay change to");
    const existing = (primary.payRates ?? []).find((p: any) => String(p.effectiveDate ?? "").slice(0, 10) === payload.effectiveDate) ?? null;
    if (existing) {
      if (Number(existing.payRate) === Number(payload.payRate)) return { responseRef: `pay:${existing.payId}`, warning: "pay row already present with this rate", xref };
      await this.client.put(company, `/employeeJob/${id}/job/${primary.jobId}/pay/${existing.payId}`, payload);
      return { responseRef: `pay:${existing.payId}`, xref };
    }
    const added = await this.client.post(company, `/employeeJob/${id}/job/${primary.jobId}/pay`, payload);
    return { responseRef: `pay:${added?.payId ?? primary.jobId}`, xref };
  }

  private async update(company: string, plan: Plan, ctx: DeliveryContext): Promise<ExecuteResult> {
    const { id, xref } = await this.resolveEmployee(company, ctx);
    const variants: any[] = Array.isArray(plan.payload) ? patchVariants(plan.payload as any[]) : [plan.payload];
    let refused: any = null;
    for (let i = 0; i < variants.length; i++) {
      try {
        await this.client.patch(company, `/employee/${id}`, variants[i]);
        if (i === 0) return { responseRef: `employee:${id}`, xref };
        return { responseRef: `employee:${id}`, xref,
                 warning: `Clearview refused the documented field name; accepted ${variants[i].map((o: any) => o.path).join(", ")}` };
      } catch (e) { if (!pathNotFound(e)) throw e; refused = e; }        // a refused patch changed nothing
    }
    throw new DeliveryError("dead", variants.length > 1
      ? `${refused.message} Tried ${variants.length} spellings of the field name; none accepted` : refused.message);
  }

  /** Before a create is planned (live only): is the employee already in Clearview? By externalId, else by employeeNumber.
   *  A hit becomes the xref, so the plan is a rehire (return from leave, rehire, or a hire Flexspring already created)
   *  instead of a duplicate import. null = unknown to Clearview: the import goes ahead. */
  async resolveExisting(ctx: DeliveryContext): Promise<{ externalId: string; source: "matched" } | null> {
    const emp = ctx.employment;
    if (!emp) return null;
    const company = emp.companyId ?? "";
    try {
      const id1 = idOf(await this.reads.employeeByExternalId(company, emp.employeeId));
      if (id1) return { externalId: String(id1), source: "matched" };
      if (!emp.employeeNumber) return null;
      const byNumber = await this.reads.employeeByNumber(company, emp.employeeNumber);
      const id2 = idOf(byNumber);
      if (!id2) return null;
      if (!sameName(stdOf(byNumber).lastName, emp.lastName)) this.log(`employee ${emp.employeeId}: linked by employeeNumber before create; last name differs from Clearview (name change?)`);
      return { externalId: String(id2), source: "matched" };
    } catch (e) { throw classify(e); }
  }

  /** After an import: has Payroll added the employee? By externalId, else by employeeNumber + last name. */
  async resolveCreated(p: PendingCreate): Promise<{ externalId: string; source: "created" | "matched" } | null> {
    const company = p.companyId ?? "";
    try {
      const byExternal = await this.reads.employeeByExternalId(company, p.employeeId);
      const id1 = idOf(byExternal);
      if (id1) return { externalId: String(id1), source: "created" };
      if (p.employeeNumber) {
        const byNumber = await this.reads.employeeByNumber(company, p.employeeNumber);
        const id2 = idOf(byNumber);
        if (id2) return { externalId: String(id2), source: "created" };     // employee number is the key (last name may have changed)
      }
      return null;
    } catch (e) { throw classify(e); }
  }
}

/** Clearview pay type ("Hourly", "Salary", "Salaried", "H", "S") -> H / S; null when unknown. */
export function normalizePayType(v: unknown): "H" | "S" | null {
  const s = String(v ?? "").trim().toUpperCase();
  if (!s) return null;
  if (s === "H" || s.startsWith("HOUR")) return "H";
  if (s === "S" || s.startsWith("SAL")) return "S";
  return null;
}

/** The latest pay row on a Clearview job (effective on or before today): rate and pay type. */
export function currentPay(job: any): { payRate: number; payTypeCode: "H" | "S" | null } {
  const today = new Date().toISOString().slice(0, 10);
  const rows: any[] = (job?.payRates ?? []).filter((p: any) => String(p.effectiveDate ?? "").slice(0, 10) <= today);
  rows.sort((a, b) => String(b.effectiveDate).localeCompare(String(a.effectiveDate)));
  return { payRate: Number(rows[0]?.payRate ?? 0), payTypeCode: normalizePayType(rows[0]?.payType ?? rows[0]?.payTypeCode) };
}
export const currentRate = (job: any): number => currentPay(job).payRate;
