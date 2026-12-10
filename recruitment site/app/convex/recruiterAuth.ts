import { v } from "convex/values";
import { env, internalAction, internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { escapeHtml, layout, queueEmail, siteUrl } from "./email";

// Called from auth.ts's afterUserCreatedOrUpdated callback right after a new
// recruiter account is created. Emails the admin a one-click approve link;
// the recruiter has no working session until that link is used.
const APPROVAL_LINK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const sendApprovalEmail = internalAction({
  args: { recruiterEmail: v.string(), approvalToken: v.string() },
  handler: async (ctx, args) => {
    const adminEmail = env.ADMIN_EMAIL;
    if (!adminEmail) {
      console.error("Recruiter signup notification skipped — ADMIN_EMAIL is not set on this deployment.");
      return;
    }
    const approveUrl = `${env.CONVEX_SITE_URL}/admin/approve-recruiter?token=${args.approvalToken}`;
    await ctx.scheduler.runAfter(0, internal.email.send, {
      to: adminEmail,
      subject: `New recruiter signup: ${args.recruiterEmail}`,
      kind: "recruiter_signup",
      sensitive: false,
      html: layout({
        heading: "New recruiter signup",
        paragraphs: [
          `A new recruiter account was just created: <strong>${escapeHtml(args.recruiterEmail)}</strong>`,
          "They cannot sign in until you approve this account.",
        ],
        button: { label: "Approve this recruiter", url: approveUrl },
      }),
    });
  },
});

export const approveByToken = internalMutation({
  args: { approvalToken: v.string() },
  handler: async (ctx, args) => {
    const profile = await ctx.db
      .query("recruiterProfiles")
      .withIndex("by_approvalToken", (q) => q.eq("approvalToken", args.approvalToken))
      .unique();
    if (!profile) {
      return { ok: false as const, message: "This approval link is invalid or has already been used." };
    }
    if (profile.status === "approved") {
      return { ok: true as const, message: `${profile.email} is already approved.` };
    }
    // Links expire so an old email sitting in an inbox can't be used later.
    // An expired link isn't a dead end: a fresh one goes to the admin.
    if (Date.now() - (profile.approvalTokenIssuedAt ?? profile.createdAt) > APPROVAL_LINK_MAX_AGE_MS) {
      const approvalToken = crypto.randomUUID();
      await ctx.db.patch(profile._id, { approvalToken, approvalTokenIssuedAt: Date.now() });
      await ctx.scheduler.runAfter(0, internal.recruiterAuth.sendApprovalEmail, {
        recruiterEmail: profile.email,
        approvalToken,
      });
      return {
        ok: false as const,
        message: "This approval link has expired. A fresh one has just been emailed to the admin address.",
      };
    }
    await ctx.db.patch(profile._id, { status: "approved", respondedAt: Date.now() });
    await queueEmail(ctx, {
      to: profile.email,
      subject: "Your Netlink recruiter account is approved",
      kind: "recruiter_approved",
      html: layout({
        heading: "You're approved",
        paragraphs: ["An admin has approved your recruiter account. You can sign in now."],
        button: { label: "Sign in", url: `${siteUrl()}/recruiter` },
      }),
    });
    return { ok: true as const, message: `${profile.email} has been approved and can now sign in.` };
  },
});
