"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { TaskGraph } from "@/lib/workbench/graph";
import { createTaskTreeFollower } from "./task-tree-follow";

export function useTaskTreeFollow(scrollRef: React.RefObject<HTMLElement | null>, graph: TaskGraph | null, scope: string) {
  const [following, setFollowing] = useState(true);
  const follower = useRef<ReturnType<typeof createTaskTreeFollower> | null>(null);
  const sessionId = graph?.sessionId;
  useEffect(() => {
    if (!scrollRef.current) return;
    const next = createTaskTreeFollower(scrollRef.current, setFollowing);
    follower.current = next;
    return () => { next.destroy(); follower.current = null; };
  }, [scrollRef, scope, sessionId]);
  useEffect(() => { if (graph) follower.current?.update(graph); }, [graph, scope]);
  const resume = useCallback(() => follower.current?.resume(), []);
  return { following, resume };
}
