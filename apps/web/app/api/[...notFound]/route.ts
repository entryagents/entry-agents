import { NextResponse } from "next/server";

function handleNotFound() {
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}

export const GET = handleNotFound;
export const POST = handleNotFound;
export const PUT = handleNotFound;
export const PATCH = handleNotFound;
export const DELETE = handleNotFound;
export const OPTIONS = handleNotFound;
export const HEAD = handleNotFound;
