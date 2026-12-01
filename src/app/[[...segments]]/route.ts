import { serve } from "../../mirror/response";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = serve;
export const HEAD = serve;
export const POST = serve;
