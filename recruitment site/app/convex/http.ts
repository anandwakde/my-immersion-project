import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { auth } from "./auth";

const http = httpRouter();

auth.addHttpRoutes(http);

function esc(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function page(body: string): Response {
  return new Response(
    `<!doctype html><html><head><meta charset="UTF-8" /><meta name="robots" content="noindex" /><title>Recruiter approval</title>
    <style>body{font-family:system-ui,sans-serif;color:#111;max-width:480px;margin:80px auto;text-align:center;padding:0 20px;}
    .icon{font-size:40px;} button{font:inherit;font-weight:600;padding:12px 24px;border:0;border-radius:8px;background:#1d4ed8;color:#fff;cursor:pointer;}</style>
    </head><body>${body}</body></html>`,
    {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
      },
    },
  );
}

function approvalPage(message: string, ok: boolean): Response {
  return page(`<p class="icon">${ok ? "✅" : "⚠️"}</p><h2>${esc(message)}</h2>`);
}

// Opening the emailed link only shows a button — nothing is approved yet.
// Email security scanners (Outlook, Gmail) often open links by themselves
// to check them; with a plain GET-approves link, that could approve a
// recruiter nobody actually looked at. Approval needs the button press (POST).
http.route({
  path: "/admin/approve-recruiter",
  method: "GET",
  handler: httpAction(async (_ctx, request) => {
    const token = new URL(request.url).searchParams.get("token");
    if (!token) {
      return approvalPage("Missing approval token.", false);
    }
    return page(`<h2>Approve this recruiter?</h2>
      <p>Only approve if you recognise the person who signed up.</p>
      <form method="POST" action="/admin/approve-recruiter">
        <input type="hidden" name="token" value="${esc(token)}" />
        <button type="submit">Yes, approve</button>
      </form>`);
  }),
});

http.route({
  path: "/admin/approve-recruiter",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const form = await request.formData().catch(() => null);
    const token = form?.get("token");
    if (typeof token !== "string" || token === "") {
      return approvalPage("Missing approval token.", false);
    }
    const result = await ctx.runMutation(internal.recruiterAuth.approveByToken, {
      approvalToken: token,
    });
    return approvalPage(result.message, result.ok);
  }),
});

export default http;
