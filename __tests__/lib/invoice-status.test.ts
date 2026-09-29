import { describe, it, expect } from "vitest"
import { invoiceDeleteRefusal, invoicePaidRefusal, isOpenInvoiceStatus } from "@/lib/invoice-status"

describe("deleting an invoice", () => {
  it("is allowed for a draft or an unsent preview", () => {
    expect(invoiceDeleteRefusal("DRAFT")).toBeNull()
    expect(invoiceDeleteRefusal("VOID")).toBeNull()
  })

  it("is refused once it has been sent, paid or not (rule 16: it stays on record)", () => {
    for (const status of ["SENT", "OVERDUE", "PAID"]) {
      expect(invoiceDeleteRefusal(status)).toContain("stays on record")
    }
  })

  it("is refused for a status it does not recognise", () => {
    expect(invoiceDeleteRefusal("SOMETHING_NEW")).not.toBeNull()
  })
})

describe("marking an invoice paid", () => {
  it("is allowed once it has been sent", () => {
    expect(invoicePaidRefusal("SENT")).toBeNull()
    expect(invoicePaidRefusal("OVERDUE")).toBeNull()
  })

  it("is refused for a preview, whatever the caller says", () => {
    expect(invoicePaidRefusal("VOID")).toContain("preview")
    expect(invoicePaidRefusal("VOID", { recordingSettled: true })).toContain("preview")
  })

  it("is refused for a draft unless it is being recorded as already settled", () => {
    expect(invoicePaidRefusal("DRAFT")).toContain("not been sent")
    expect(invoicePaidRefusal("DRAFT", { recordingSettled: true })).toBeNull()
  })
})

describe("an open invoice", () => {
  it("is one sent and not yet paid", () => {
    expect(["DRAFT", "VOID", "SENT", "OVERDUE", "PAID"].filter(isOpenInvoiceStatus)).toEqual(["SENT", "OVERDUE"])
  })
})
