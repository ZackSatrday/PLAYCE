import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import {
  getLessonProgressForUser,
  LessonProgressError,
  recordLessonProgress,
  recordResumeOpen,
} from "@/lib/lms/lesson-progress";
import { computeResumeSeconds } from "@/lib/lms/progress-checkpoint";
import { parseProgressBody } from "@/lib/lms/progress-request";

/** Checkpoint write: upserts `lesson_progress` for the signed-in user. */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const input = parseProgressBody(body);
  if (!input) {
    return NextResponse.json(
      { error: "Invalid progress payload" },
      { status: 400 },
    );
  }

  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const result = await recordLessonProgress(supabase, user.id, input);
    return NextResponse.json({
      ok: true,
      position_seconds: result.positionSeconds,
      completed: result.completed,
    });
  } catch (error) {
    if (error instanceof LessonProgressError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status },
      );
    }
    return NextResponse.json({ error: "Failed" }, { status: 500 });
  }
}

/** Resume read: returns the saved position for one lesson. */
export async function GET(request: Request) {
  const lessonId =
    new URL(request.url).searchParams.get("lessonId")?.trim() ?? "";
  if (!lessonId) {
    return NextResponse.json(
      { error: "Missing lessonId" },
      { status: 400 },
    );
  }

  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const progress = await getLessonProgressForUser(
      supabase,
      user.id,
      lessonId,
    );

    if (!progress) {
      return NextResponse.json({
        lesson_id: lessonId,
        last_position_seconds: 0,
        resume_seconds: 0,
        completed: false,
      });
    }

    const resumeSeconds = progress.completed
      ? 0
      : computeResumeSeconds(progress.lastPositionSeconds, null);

    if (resumeSeconds > 0) {
      await recordResumeOpen(supabase, user.id, {
        lessonId,
        savedPos: progress.lastPositionSeconds,
        soughtPos: resumeSeconds,
      });
    }

    return NextResponse.json({
      lesson_id: lessonId,
      last_position_seconds: progress.lastPositionSeconds,
      resume_seconds: resumeSeconds,
      completed: progress.completed,
    });
  } catch (error) {
    if (error instanceof LessonProgressError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status },
      );
    }
    return NextResponse.json({ error: "Failed" }, { status: 500 });
  }
}
