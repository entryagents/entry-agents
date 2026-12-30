"use client";

import "./sable-composer.css";

import { isImeComposing } from "@/lib/ime-keyboard";

import type { AskUserQuestionInput } from "@entry-agents/agent";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  ArrowUp,
  Check,
  Inbox,
  LoaderCircle,
  Mic,
  Paperclip,
  Square,
  Terminal,
  WifiOff,
} from "lucide-react";
import { toast } from "sonner";
import type { FileSuggestion } from "@/app/api/sessions/[sessionId]/files/route";
import type { SkillSuggestion } from "@/app/api/sessions/[sessionId]/skills/route";
import type { WebAgentUIMessage } from "@/app/types";
import type { FileUIPart } from "ai";
import { ComposerHighlight } from "@/components/chat/composer-highlight";
import { ChatNotice } from "@/components/chat/chat-notice";
import { FileSuggestionsDropdown } from "@/components/file-suggestions-dropdown";
import { ImageAttachmentsPreview } from "@/components/image-attachments-preview";
import { useInlineQuestion } from "@/components/inline-question-input";
import { ModelSelectorCompact } from "@/components/model-selector-compact";
import type { ModelSelectorContextInfo } from "@/components/model-selector-context-view";
import {
  nextPermissionMode,
  PermissionModeSelector,
} from "@/components/permission-mode-selector";
import { ComposerVoiceBar } from "./composer-voice-bar";
import { SelectedSkillsPreview } from "@/components/selected-skills-preview";
import { SlashCommandDropdown } from "@/components/slash-command-dropdown";
import { TextAttachmentsPreview } from "@/components/text-attachments-preview";
import {
  InlineCredentialsPanel,
  type RequestCredentialsInputData,
} from "@/components/tool-call/renderers/request-credentials-renderer";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAudioRecording } from "@/hooks/use-audio-recording";
import { useFileSuggestions } from "@/hooks/use-file-suggestions";
import { useImageAttachments } from "@/hooks/use-image-attachments";
import { useSlashCommands } from "@/hooks/use-slash-commands";
import { useTextAttachments } from "@/hooks/use-text-attachments";
import { mergeRestoredDraftText } from "@/components/chat/draft-restore";
import { canClearAcknowledgedDraft } from "@/lib/chat/draft-acknowledgment";
import { parseCompactCommand } from "@/lib/compact/parse";
import {
  ACCEPT_IMAGE_TYPES,
  type ImageAttachment,
  isValidImageType,
} from "@/lib/image-utils";
import type { ModelOption } from "@/lib/model-options";
import { sanitizeReasoningEffort } from "@/lib/model-reasoning";
import {
  clearChatDraft,
  type PromptRecallState,
  readChatDraft,
  stepPromptRecall,
  writeChatDraft,
} from "@/lib/chat/composer-drafts";
import { isLargeText } from "@/lib/text-attachment-utils";

export type ComposerMessagePayload =
  | {
      text: string;
      files?: FileUIPart[];
    }
  | {
      parts: WebAgentUIMessage["parts"];
    };

export interface BuiltComposerMessage {
  payload: ComposerMessagePayload;
  displayText: string;
  clientMessageId?: string;
}

export interface ComposerRestorePayload {
  text: string;
  snippets?: Array<{ content: string; filename?: string }>;
  files?: FileUIPart[];
}

export interface ChatComposerHandle {
  focus: () => void;
  addTextAttachment: (content: string, filename?: string) => void;
  appendMention: (mentionText: string) => void;
  restoreDraft: (payload: ComposerRestorePayload) => void;
}

export interface ChatComposerGate {
  title?: string | null;
  reason?: string | null;
  /** Unverified account status blocks spending, not draft editing or Stop. */
  transient?: boolean;
}

interface ChatComposerProps {
  chatId?: string;
  sentPrompts?: readonly string[];
  onRunShellCommand?: (command: string) => void;
  isArchived: boolean;
  isChatInFlight: boolean;
  isCreatingChat?: boolean;
  hasPendingResponse: boolean;
  composerGate: ChatComposerGate | null;
  modelId: string | null;
  reasoningEffort: string | null;
  modelOptions: ModelOption[];
  modelOptionsLoading: boolean;
  allowSnapPilotPreview?: boolean;
  isFreeTierLocked: boolean;
  freePlanModelId: string | null;
  freeTierAllowedModelIds: string[];
  onModelChange: (modelId: string) => void;
  onReasoningEffortChange: (effort: string) => void;
  onUpgradeRequired: () => void;
  permissionMode: "ask" | "autoAccept" | "fullAccess";
  isTogglingPermissionMode: boolean;
  onPermissionModeChange: (mode: "ask" | "autoAccept" | "fullAccess") => void;
  files: FileSuggestion[] | null;
  filesLoading: boolean;
  skills: SkillSuggestion[] | null;
  skillsLoading: boolean;
  pendingQuestions: AskUserQuestionInput["questions"];
  hasPendingQuestion: boolean;
  onSubmitQuestionAnswers: (answers: Record<string, string | string[]>) => void;
  onCancelQuestion: () => void;
  hasPendingCredentials?: boolean;
  pendingCredentialsInput?: RequestCredentialsInputData | null;
  onSubmitCredentials?: (keys: string[]) => void;
  onCancelCredentials?: () => void;
  queuedCount: number;
  inboxUnreadCount: number;
  isSendingInbox: boolean;
  onSubmitMessage: (built: BuiltComposerMessage) => boolean | Promise<boolean>;
  onEnqueueMessage: (built: BuiltComposerMessage) => boolean | Promise<boolean>;
  onSendInboxMessage: (text: string) => Promise<boolean | undefined>;
  onStopStream: () => void;
  contextUsageSlot?: ReactNode;
  contextInfo?: ModelSelectorContextInfo | null;
  topPanelsSlot?: ReactNode;
  overlaySlot?: ReactNode;
  initialDraftText?: string | null;
}

// The browser's online bit is only a local connectivity hint, not proof
// that Entry is reachable. Preserve the normal receipt/reconnect flow when
// it says online, but do not start new actions when it explicitly says offline.
function browserOnlineHint(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function subscribeBrowserOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

export const ChatComposer = memo(
  forwardRef<ChatComposerHandle, ChatComposerProps>(function ChatComposer(
    {
      chatId,
      sentPrompts,
      onRunShellCommand,
      isArchived,
      isChatInFlight,
      isCreatingChat = false,
      hasPendingResponse,
      composerGate,
      modelId,
      reasoningEffort,
      modelOptions,
      modelOptionsLoading,
      allowSnapPilotPreview = false,
      isFreeTierLocked,
      freePlanModelId,
      freeTierAllowedModelIds,
      onModelChange,
      onReasoningEffortChange,
      onUpgradeRequired,
      permissionMode,
      isTogglingPermissionMode,
      onPermissionModeChange,
      files,
      filesLoading,
      skills,
      skillsLoading,
      pendingQuestions,
      hasPendingQuestion,
      onSubmitQuestionAnswers,
      onCancelQuestion,
      hasPendingCredentials = false,
      pendingCredentialsInput = null,
      onSubmitCredentials,
      onCancelCredentials,
      queuedCount,
      inboxUnreadCount,
      isSendingInbox,
      onSubmitMessage,
      onEnqueueMessage,
      onSendInboxMessage,
      onStopStream,
      contextUsageSlot,
      contextInfo,
      topPanelsSlot,
      overlaySlot,
      initialDraftText,
    },
    ref,
  ) {
    const hardLocked =
      isArchived || Boolean(composerGate && !composerGate.transient);
    const [input, setInput] = useState(
      () => initialDraftText?.trim() || readChatDraft(chatId),
    );
    const [cursorPosition, setCursorPosition] = useState(0);
    const [isDragging, setIsDragging] = useState(false);
    const [planMode, setPlanMode] = useState(false);
    const isOnline = useSyncExternalStore(
      subscribeBrowserOnline,
      browserOnlineHint,
      () => true,
    );
    const [recallState, setRecallState] = useState<PromptRecallState>({
      index: null,
      stashedDraft: "",
    });
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const highlightRef = useRef<HTMLDivElement>(null);
    const prevChatIdRef = useRef<string | undefined>(chatId);

    // Restore persisted draft when switching between chats
    useEffect(() => {
      if (prevChatIdRef.current !== chatId) {
        prevChatIdRef.current = chatId;
        const restored = readChatDraft(chatId);
        setInput(restored);
        setCursorPosition(restored.length);
        setRecallState({ index: null, stashedDraft: "" });
      }
    }, [chatId]);

    // Persist per-chat draft text (debounced + flushed on pagehide/beforeunload)
    useEffect(() => {
      writeChatDraft(chatId, input);
    }, [chatId, input]);

    const isIosDevice = useMemo(() => {
      if (typeof navigator === "undefined") {
        return false;
      }
      return (
        /iPad|iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
      );
    }, []);

    const {
      images,
      addImage,
      addImages,
      addImageAttachments,
      removeImage,
      clearImages,
      getFileParts,
      fileInputRef,
      openFilePicker,
    } = useImageAttachments();

    const {
      textAttachments,
      addTextAttachment,
      removeTextAttachment,
      clearTextAttachments,
    } = useTextAttachments();

    const [selectedSkills, setSelectedSkills] = useState<SkillSuggestion[]>([]);
    const [savingSubmission, setSavingSubmission] = useState(false);
    const savingSubmissionRef = useRef(false);
    const attemptRef = useRef<{ fingerprint: string; id: string } | null>(null);
    const latestDraftRef = useRef({
      input,
      images,
      textAttachments,
      selectedSkills,
    });
    latestDraftRef.current = { input, images, textAttachments, selectedSkills };

    const removeSelectedSkill = useCallback((name: string) => {
      setSelectedSkills((prev) => prev.filter((s) => s.name !== name));
    }, []);

    const clearSelectedSkills = useCallback(() => {
      setSelectedSkills([]);
    }, []);

    const voiceBaseInputRef = useRef<string>("");

    const handleLiveTranscript = useCallback((transcript: string) => {
      const base = voiceBaseInputRef.current;
      if (!transcript) {
        setInput(base);
        return;
      }
      const sep = base.length > 0 && !/\s$/.test(base) ? " " : "";
      setInput(`${base}${sep}${transcript}`);
    }, []);

    const {
      state: recordingState,
      elapsedSeconds: recordingElapsedSeconds,
      audioLevels: recordingAudioLevels,
      error: recordingError,
      clearError: clearRecordingError,
      cancelRecording,
      stopRecording,
      toggleRecording,
    } = useAudioRecording({ onTranscript: handleLiveTranscript });

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          inputRef.current?.focus();
        },
        addTextAttachment: (content: string, filename?: string) => {
          addTextAttachment(content, filename);
        },
        appendMention: (mentionText: string) => {
          const clean = mentionText.trim();
          if (!clean) {
            inputRef.current?.focus();
            return;
          }
          setInput((prev) => {
            const sep = prev.length > 0 && !/\s$/.test(prev) ? " " : "";
            const next = `${prev}${sep}${clean} `;
            const caret = next.length;
            setCursorPosition(caret);
            requestAnimationFrame(() => {
              const field = inputRef.current;
              if (!field) return;
              field.focus();
              field.setSelectionRange(caret, caret);
            });
            return next;
          });
        },
        restoreDraft: (payload: ComposerRestorePayload) => {
          const caretPos = payload.text.length;
          setInput((prev) => mergeRestoredDraftText(payload.text, prev));
          setCursorPosition(caretPos);
          if (payload.snippets && payload.snippets.length > 0) {
            for (const snippet of payload.snippets) {
              addTextAttachment(snippet.content, snippet.filename);
            }
          }
          if (payload.files && payload.files.length > 0) {
            const restoredImages: ImageAttachment[] = payload.files
              .filter(
                (
                  file,
                ): file is FileUIPart & {
                  mediaType: ImageAttachment["mediaType"];
                } =>
                  isValidImageType(file.mediaType) &&
                  typeof file.url === "string" &&
                  file.url.length > 0,
              )
              .map((file, index) => ({
                id: `restored-${Date.now()}-${index}`,
                dataUrl: file.url,
                mediaType: file.mediaType,
                ...(file.filename ? { filename: file.filename } : {}),
              }));
            if (restoredImages.length > 0) {
              addImageAttachments(restoredImages);
            }
          }
          requestAnimationFrame(() => {
            const field = inputRef.current;
            if (!field) return;
            field.focus();
            field.setSelectionRange(caretPos, caretPos);
          });
        },
      }),
      [addImageAttachments, addTextAttachment],
    );

    useEffect(() => {
      const handleInsertPrompt = (event: Event) => {
        const custom = event as CustomEvent<{ text?: string }>;
        const text = custom.detail?.text;
        if (typeof text !== "string" || !text) return;
        setInput(text);
        setCursorPosition(text.length);
        setTimeout(() => {
          if (inputRef.current) {
            inputRef.current.focus();
            inputRef.current.setSelectionRange(text.length, text.length);
          }
        }, 0);
      };

      window.addEventListener(
        "entry:insert-composer-prompt",
        handleInsertPrompt,
      );
      return () => {
        window.removeEventListener(
          "entry:insert-composer-prompt",
          handleInsertPrompt,
        );
      };
    }, []);

    const handleTextareaFocus = useCallback(() => {}, []);

    // Auto-resize textarea up to 3 lines
    useEffect(() => {
      const textarea = inputRef.current;
      if (!textarea) return;

      const computedStyle = getComputedStyle(textarea);
      const lineHeight = parseFloat(computedStyle.lineHeight) || 24;
      const maxHeight = lineHeight * 3;
      const currentHeight = textarea.offsetHeight;

      textarea.style.height = "0";
      const scrollHeight = textarea.scrollHeight;
      const newHeight = Math.min(scrollHeight, maxHeight);

      if (Math.abs(newHeight - currentHeight) > 1) {
        textarea.style.height = `${newHeight}px`;
      } else {
        textarea.style.height = `${currentHeight}px`;
      }
    }, [input]);

    const handleFileSelect = useCallback(
      (value: string, mentionStart: number, cursorPos: number) => {
        setInput((prev) => {
          const before = prev.slice(0, mentionStart);
          const after = prev.slice(cursorPos);
          const newInput = `${before}@${value} ${after}`;
          const newCursorPos = mentionStart + value.length + 2;
          setCursorPosition(newCursorPos);
          setTimeout(() => {
            if (inputRef.current && inputRef.current.value === newInput) {
              inputRef.current.focus();
              inputRef.current.setSelectionRange(newCursorPos, newCursorPos);
            }
          }, 0);
          return newInput;
        });
      },
      [],
    );

    const {
      showSuggestions,
      suggestions,
      selectedIndex,
      handleKeyDown: handleSuggestionsKeyDown,
      mentionInfo,
    } = useFileSuggestions({
      inputValue: input,
      cursorPosition,
      files,
      onSelect: handleFileSelect,
    });

    const handleSlashCommandSelect = useCallback(
      (skillName: string, slashStart: number, cursorPos: number) => {
        const matched = skills?.find((s) => s.name === skillName);
        if (matched && matched.source !== "command") {
          setSelectedSkills((prev) =>
            prev.some((s) => s.name === matched.name)
              ? prev
              : [...prev, matched],
          );
          setInput((prev) => {
            const before = prev.slice(0, slashStart);
            const after = prev.slice(cursorPos).replace(/^\s+/, "");
            const newInput = `${before}${after}`;
            const newCursorPos = slashStart;
            setCursorPosition(newCursorPos);
            setTimeout(() => {
              if (inputRef.current && inputRef.current.value === newInput) {
                inputRef.current.focus();
                inputRef.current.setSelectionRange(newCursorPos, newCursorPos);
              }
            }, 0);
            return newInput;
          });
          return;
        }
        setInput((prev) => {
          const before = prev.slice(0, slashStart);
          const after = prev.slice(cursorPos);
          const newInput = `${before}/${skillName} ${after}`;
          const newCursorPos = slashStart + skillName.length + 2;
          setCursorPosition(newCursorPos);
          setTimeout(() => {
            if (inputRef.current && inputRef.current.value === newInput) {
              inputRef.current.focus();
              inputRef.current.setSelectionRange(newCursorPos, newCursorPos);
            }
          }, 0);
          return newInput;
        });
      },
      [skills],
    );

    const {
      showSlashCommands,
      slashSuggestions,
      selectedSlashIndex,
      handleSlashKeyDown,
      slashInfo,
    } = useSlashCommands({
      inputValue: input,
      cursorPosition,
      skills,
      onSelect: handleSlashCommandSelect,
    });

    const emptyQuestions = useMemo(
      () => [] as AskUserQuestionInput["questions"],
      [],
    );

    const inlineQuestion = useInlineQuestion({
      questions: hasPendingQuestion ? pendingQuestions : emptyQuestions,
      onSubmit: (answers) => {
        if (!composerGate) onSubmitQuestionAnswers(answers);
      },
      onCancel: () => {
        if (!composerGate) onCancelQuestion();
      },
      textareaValue: input,
      onTextareaChange: setInput,
    });

    const showInlineQuestion = inlineQuestion.isActive;
    const isShellMode =
      !isArchived &&
      !showInlineQuestion &&
      !composerGate &&
      Boolean(onRunShellCommand) &&
      input.startsWith("!");
    const canRunShell = isShellMode && input.slice(1).trim().length > 0;
    const skillNames = useMemo(
      () => (skills ?? []).map((s) => s.name),
      [skills],
    );
    const suggestOriginX = useMemo(() => {
      const triggerPos =
        mentionInfo?.mentionStart ?? slashInfo?.slashStart ?? 0;
      const lineStart =
        input.lastIndexOf("\n", Math.max(0, triggerPos - 1)) + 1;
      const col = Math.max(0, triggerPos - lineStart);
      return Math.max(16, Math.min(480, 16 + col * 8));
    }, [input, mentionInfo?.mentionStart, slashInfo?.slashStart]);
    const hasComposerContent = isShellMode
      ? canRunShell
      : input.trim().length > 0 ||
        images.length > 0 ||
        textAttachments.length > 0 ||
        selectedSkills.length > 0;

    const buildPayload = useCallback((): BuiltComposerMessage | null => {
      const hasContent =
        input.trim() ||
        images.length > 0 ||
        textAttachments.length > 0 ||
        selectedSkills.length > 0;
      if (!hasContent) {
        return null;
      }

      const skillPrefix = selectedSkills.map((s) => `/${s.name}`).join(" ");
      const baseText = skillPrefix
        ? input.trim()
          ? `${skillPrefix} ${input}`
          : skillPrefix
        : input;
      const alreadyPlanPrefixed = /^\/plan(?:-mode)?(?:\s|$)/i.test(
        baseText.trimStart(),
      );
      const messageText =
        planMode && !alreadyPlanPrefixed
          ? `/plan ${baseText.trimStart()}`.trim()
          : baseText;
      const fileParts = getFileParts();
      const hasSnippets = textAttachments.length > 0;
      let payload: ComposerMessagePayload;

      if (hasSnippets) {
        const parts: WebAgentUIMessage["parts"] = [];
        if (messageText.trim()) {
          parts.push({ type: "text" as const, text: messageText });
        }
        if (fileParts) {
          for (const f of fileParts) {
            parts.push(f);
          }
        }
        for (const attachment of textAttachments) {
          parts.push({
            type: "data-snippet" as const,
            id: attachment.id,
            data: {
              content: attachment.content,
              filename: attachment.filename,
            },
          });
        }
        payload = { parts };
      } else {
        payload = { text: messageText, files: fileParts };
      }

      return { payload, displayText: messageText };
    }, [
      getFileParts,
      images.length,
      input,
      planMode,
      selectedSkills,
      textAttachments,
    ]);

    const handleMicClick = async () => {
      clearRecordingError();
      if (recordingState === "idle") {
        voiceBaseInputRef.current = input;
      }
      const transcribedText = await toggleRecording();
      if (transcribedText) {
        setInput((prev) =>
          prev ? `${prev} ${transcribedText}` : transcribedText,
        );
      }
      inputRef.current?.focus();
    };

    const handleVoiceCancel = () => {
      cancelRecording();
      setInput(voiceBaseInputRef.current);
      inputRef.current?.focus();
    };

    const handleVoiceConfirm = async () => {
      const transcribedText = await stopRecording();
      if (transcribedText) {
        setInput((prev) =>
          prev ? `${prev} ${transcribedText}` : transcribedText,
        );
      }
      inputRef.current?.focus();
    };

    const defaultReasoningEffort = useMemo(
      () =>
        modelOptions.find((m) => m.id === modelId)?.defaultReasoningEffort ??
        null,
      [modelId, modelOptions],
    );
    const sanitizedReasoningEffort = useMemo(
      () =>
        modelId
          ? modelOptions.length > 0
            ? sanitizeReasoningEffort(modelId, reasoningEffort, modelOptions)
            : reasoningEffort
          : null,
      [modelId, modelOptions, reasoningEffort],
    );
    const isBusy = isChatInFlight || hasPendingResponse;

    return (
      <>
        <input
          ref={fileInputRef}
          type="file"
          accept={ACCEPT_IMAGE_TYPES}
          multiple
          onChange={(e) => {
            const selectedFiles = e.target.files;
            if (selectedFiles && selectedFiles.length > 0) {
              const totalCurrent = images.length + textAttachments.length;
              if (totalCurrent >= 5) {
                toast.error("Maximum 5 attachments allowed per message");
              } else {
                const remaining = 5 - totalCurrent;
                const filesToAdd = Array.from(selectedFiles).slice(
                  0,
                  remaining,
                );
                if (selectedFiles.length > remaining) {
                  toast.error("Maximum 5 attachments allowed per message");
                }
                addImages(filesToAdd);
              }
            }
            e.target.value = "";
          }}
          className="hidden"
        />
        <div className="relative">
          {!isShellMode && showSuggestions && (
            <FileSuggestionsDropdown
              suggestions={suggestions}
              selectedIndex={selectedIndex}
              originX={suggestOriginX}
              onSelect={(suggestion) => {
                if (mentionInfo) {
                  handleFileSelect(
                    suggestion.value,
                    mentionInfo.mentionStart,
                    cursorPosition,
                  );
                }
              }}
              isLoading={filesLoading}
            />
          )}
          {!isShellMode && showSlashCommands && !showSuggestions && (
            <SlashCommandDropdown
              suggestions={slashSuggestions}
              selectedIndex={selectedSlashIndex}
              originX={suggestOriginX}
              onSelect={(suggestion) => {
                if (slashInfo) {
                  handleSlashCommandSelect(
                    suggestion.name,
                    slashInfo.slashStart,
                    cursorPosition,
                  );
                }
              }}
              isLoading={skillsLoading}
            />
          )}
          {!isOnline && (
            <ChatNotice
              className="mb-2"
              icon={WifiOff}
              title={
                isBusy
                  ? "Offline · Started runs can continue"
                  : "Offline · Reconnect to send"
              }
            />
          )}
          {topPanelsSlot}
          {planMode &&
            !isBusy &&
            !isArchived &&
            !composerGate &&
            !showInlineQuestion && (
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] px-3 py-1.5 text-xs">
                <span className="font-medium text-emerald-700 dark:text-emerald-300">
                  Plan mode · read-only
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 rounded-lg px-2 text-xs text-muted-foreground hover:text-foreground"
                    disabled={!isOnline}
                    onClick={() => {
                      if (!browserOnlineHint()) return;
                      const promptText =
                        "/plan Use ask_user_question to clarify any open decisions or trade-offs before finalizing the plan.";
                      void onSubmitMessage({
                        payload: { text: promptText },
                        displayText: promptText,
                      });
                    }}
                  >
                    Clarify
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 rounded-lg px-2.5 text-xs"
                    onClick={() => {
                      setInput((prev) =>
                        prev.trim() ? prev : "Revise the plan: ",
                      );
                      window.requestAnimationFrame(() => {
                        const el = inputRef.current;
                        if (el) {
                          el.focus();
                          el.setSelectionRange(
                            el.value.length,
                            el.value.length,
                          );
                        }
                      });
                    }}
                  >
                    Revise
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 rounded-lg bg-emerald-600 px-2.5 text-xs font-medium text-white hover:bg-emerald-500"
                    disabled={!isOnline}
                    onClick={() => {
                      if (!browserOnlineHint()) return;
                      setPlanMode(false);
                      const approveText =
                        "Plan approved. Execute it step-by-step now.";
                      void onSubmitMessage({
                        payload: { text: approveText },
                        displayText: approveText,
                      });
                    }}
                  >
                    Approve & Build
                  </Button>
                </div>
              </div>
            )}
          <div
            className={`sable-cmp-card relative overflow-hidden ${isDragging ? "ring-2 ring-foreground/30" : ""}`}
          >
            {overlaySlot && (
              // Offline already explains why an unverified usage check cannot
              // proceed. Keep the overlay mounted (including a pending Retry)
              // and leave the actual send gate in force until verification.
              <div
                hidden={
                  !isOnline && !isArchived && Boolean(composerGate?.transient)
                }
              >
                {overlaySlot}
              </div>
            )}
            {hasPendingCredentials &&
            pendingCredentialsInput &&
            onSubmitCredentials &&
            onCancelCredentials &&
            !isArchived &&
            !composerGate ? (
              <InlineCredentialsPanel
                input={pendingCredentialsInput}
                onSaved={onSubmitCredentials}
                onCancel={onCancelCredentials}
              />
            ) : (
              <form
                className={hardLocked ? "opacity-60" : undefined}
                inert={hardLocked}
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (showInlineQuestion) return;
                  if (isArchived || isCreatingChat) return;
                  if (composerGate || !browserOnlineHint()) return;

                  if (isShellMode) {
                    const command = input.slice(1).trim();
                    if (!command) return;
                    setInput("");
                    clearChatDraft(chatId);
                    setRecallState({ index: null, stashedDraft: "" });
                    onRunShellCommand?.(command);
                    return;
                  }

                  const built = buildPayload();
                  if (!built) return;

                  if (savingSubmissionRef.current) return;
                  const rawText = input.trim();
                  if (isBusy && parseCompactCommand(rawText)) {
                    toast.info("Available when this turn ends");
                    return;
                  }

                  const fingerprint = JSON.stringify(built.payload);
                  if (attemptRef.current?.fingerprint !== fingerprint) {
                    attemptRef.current = {
                      fingerprint,
                      id: crypto.randomUUID(),
                    };
                  }
                  const submitted = {
                    ...built,
                    clientMessageId: attemptRef.current.id,
                  };
                  const submittedDraft = latestDraftRef.current;
                  savingSubmissionRef.current = true;
                  setSavingSubmission(true);
                  try {
                    let accepted: boolean | undefined;
                    if (isBusy && /^\/inbox\s+/i.test(rawText)) {
                      const inboxText = rawText
                        .replace(/^\/inbox\s+/i, "")
                        .trim();
                      if (
                        images.length ||
                        textAttachments.length ||
                        selectedSkills.length
                      ) {
                        toast.error(
                          "Queue the message to preserve attachments and skills.",
                        );
                        return;
                      }
                      accepted = inboxText
                        ? await onSendInboxMessage(inboxText)
                        : false;
                    } else {
                      accepted = isBusy
                        ? await onEnqueueMessage(submitted)
                        : await onSubmitMessage(submitted);
                    }
                    // A new draft typed while waiting for acceptance belongs to
                    // the user. Do not clear it along with the accepted payload.
                    if (accepted === true) {
                      attemptRef.current = null;
                      const current = latestDraftRef.current;
                      if (
                        canClearAcknowledgedDraft(true, submittedDraft, current)
                      ) {
                        setInput("");
                        clearChatDraft(chatId);
                        setRecallState({ index: null, stashedDraft: "" });
                        clearImages();
                        clearTextAttachments();
                        clearSelectedSkills();
                      }
                    }
                  } catch {
                    toast.error(
                      "Message could not be sent. Your draft is still here.",
                    );
                  } finally {
                    savingSubmissionRef.current = false;
                    setSavingSubmission(false);
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={(e) => {
                  e.preventDefault();
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                    setIsDragging(false);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  const droppedFiles = e.dataTransfer.files;
                  if (droppedFiles.length > 0) {
                    const totalCurrent = images.length + textAttachments.length;
                    if (totalCurrent >= 5) {
                      toast.error("Maximum 5 attachments allowed per message");
                    } else {
                      const remaining = 5 - totalCurrent;
                      const filesToAdd = Array.from(droppedFiles).slice(
                        0,
                        remaining,
                      );
                      if (droppedFiles.length > remaining) {
                        toast.error(
                          "Maximum 5 attachments allowed per message",
                        );
                      }
                      addImages(filesToAdd);
                    }
                  }
                }}
              >
                {(images.length > 0 ||
                  textAttachments.length > 0 ||
                  selectedSkills.length > 0) && (
                  <div className="flex flex-wrap items-start gap-2 px-4 pt-3">
                    {images.length > 0 && (
                      <ImageAttachmentsPreview
                        images={images}
                        onRemove={removeImage}
                        className="p-0"
                      />
                    )}
                    {textAttachments.length > 0 && (
                      <TextAttachmentsPreview
                        attachments={textAttachments}
                        onRemove={removeTextAttachment}
                        className="p-0"
                      />
                    )}
                    {selectedSkills.length > 0 && (
                      <SelectedSkillsPreview
                        skills={selectedSkills}
                        onRemove={removeSelectedSkill}
                        className="p-0"
                      />
                    )}
                  </div>
                )}

                {showInlineQuestion && (
                  <div inert={Boolean(composerGate)}>
                    {inlineQuestion.questionHeaderUI}
                  </div>
                )}

                <div className="px-4 pb-2 pt-3">
                  <div className="relative">
                    <ComposerHighlight
                      ref={highlightRef}
                      text={input}
                      skillNames={skillNames}
                      shell={isShellMode}
                      className={
                        isShellMode
                          ? "font-mono text-[13.5px] leading-6 [font-variant-ligatures:none]"
                          : "text-base leading-6"
                      }
                    />
                    {isShellMode && input === "!" && (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 left-0 select-none truncate font-mono text-[13.5px] leading-6 text-muted-foreground/55"
                      >
                        <span className="invisible">!</span> Run a shell command
                        in the terminal
                      </span>
                    )}
                    <textarea
                      ref={inputRef}
                      value={input}
                      placeholder={
                        showInlineQuestion ? inlineQuestion.placeholder : ""
                      }
                      rows={1}
                      onFocus={handleTextareaFocus}
                      onScroll={(e) => {
                        if (highlightRef.current) {
                          highlightRef.current.scrollTop =
                            e.currentTarget.scrollTop;
                        }
                      }}
                      onChange={(e) => {
                        setInput(e.currentTarget.value);
                        setCursorPosition(e.currentTarget.selectionStart ?? 0);
                        if (recallState.index !== null) {
                          setRecallState({ index: null, stashedDraft: "" });
                        }
                      }}
                      onKeyDown={(e) => {
                        if (isImeComposing(e.nativeEvent)) return;
                        if (
                          e.key === "Tab" &&
                          e.shiftKey &&
                          !e.metaKey &&
                          !e.ctrlKey &&
                          !e.altKey
                        ) {
                          e.preventDefault();
                          if (!isTogglingPermissionMode && !composerGate) {
                            if (planMode) {
                              setPlanMode(false);
                              onPermissionModeChange("ask");
                            } else if (permissionMode === "fullAccess") {
                              setPlanMode(true);
                            } else {
                              onPermissionModeChange(
                                nextPermissionMode(permissionMode),
                              );
                            }
                          }
                          return;
                        }
                        if (
                          showInlineQuestion &&
                          e.key === "Enter" &&
                          !e.shiftKey
                        ) {
                          e.preventDefault();
                          if (!composerGate) inlineQuestion.handleNext();
                          return;
                        }
                        if (!isShellMode && handleSuggestionsKeyDown(e)) {
                          return;
                        }
                        if (!isShellMode && handleSlashKeyDown(e)) {
                          return;
                        }
                        if (
                          !showInlineQuestion &&
                          !e.shiftKey &&
                          !e.altKey &&
                          !e.ctrlKey &&
                          !e.metaKey &&
                          sentPrompts &&
                          sentPrompts.length > 0 &&
                          (e.key === "ArrowUp" || e.key === "ArrowDown")
                        ) {
                          const ta = e.currentTarget;
                          const selStart = ta.selectionStart ?? 0;
                          const selEnd = ta.selectionEnd ?? 0;
                          const atStart = selStart === 0 && selEnd === 0;
                          const atEnd =
                            selStart === ta.value.length &&
                            selEnd === ta.value.length;
                          if (
                            (e.key === "ArrowUp" && atStart) ||
                            (e.key === "ArrowDown" &&
                              recallState.index !== null &&
                              atEnd)
                          ) {
                            const stepped = stepPromptRecall({
                              direction: e.key === "ArrowUp" ? "up" : "down",
                              history: sentPrompts,
                              currentInput: input,
                              state: recallState,
                            });
                            if (stepped) {
                              e.preventDefault();
                              setInput(stepped.nextInput);
                              setRecallState(stepped.nextState);
                              const nextPos =
                                e.key === "ArrowUp"
                                  ? 0
                                  : stepped.nextInput.length;
                              setCursorPosition(nextPos);
                              window.requestAnimationFrame(() => {
                                inputRef.current?.setSelectionRange(
                                  nextPos,
                                  nextPos,
                                );
                              });
                              return;
                            }
                          }
                        }
                        if (e.key === "Enter" && !e.shiftKey && !isIosDevice) {
                          e.preventDefault();
                          if (!isArchived) {
                            e.currentTarget.form?.requestSubmit();
                          }
                        }
                      }}
                      onKeyUp={(e) => {
                        setCursorPosition(e.currentTarget.selectionStart ?? 0);
                      }}
                      onClick={(e) => {
                        setCursorPosition(e.currentTarget.selectionStart ?? 0);
                      }}
                      onPaste={(e) => {
                        const items = e.clipboardData?.items;
                        if (items) {
                          for (const item of items) {
                            if (isValidImageType(item.type)) {
                              const file = item.getAsFile();
                              if (file) {
                                e.preventDefault();
                                if (
                                  images.length + textAttachments.length >=
                                  5
                                ) {
                                  toast.error(
                                    "Maximum 5 attachments allowed per message",
                                  );
                                  return;
                                }
                                addImage(file).catch(() => {});
                                return;
                              }
                            }
                          }
                        }

                        const pastedText =
                          e.clipboardData?.getData("text/plain");
                        if (pastedText && isLargeText(pastedText)) {
                          e.preventDefault();
                          if (images.length + textAttachments.length >= 5) {
                            toast.error(
                              "Maximum 5 attachments allowed per message",
                            );
                            return;
                          }
                          addTextAttachment(pastedText);
                        }
                      }}
                      disabled={hardLocked}
                      className={`relative block w-full resize-none overflow-y-auto bg-transparent leading-6 text-foreground placeholder:text-muted-foreground focus:outline-none ${
                        isShellMode
                          ? "font-mono text-[13.5px] [font-variant-ligatures:none]"
                          : "text-base"
                      }`}
                      style={{ minHeight: "24px" }}
                    />
                  </div>
                </div>

                {recordingState !== "idle" ? (
                  <ComposerVoiceBar
                    state={recordingState}
                    elapsedSeconds={recordingElapsedSeconds}
                    audioLevels={recordingAudioLevels}
                    onCancel={handleVoiceCancel}
                    onConfirm={() => {
                      if (!composerGate) void handleVoiceConfirm();
                    }}
                  />
                ) : (
                  <div className="composer-controls">
                    <div className="composer-model-controls">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={openFilePicker}
                        data-composer-icon=""
                        aria-label="Attach files"
                        disabled={hardLocked}
                        className="h-8 w-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
                      >
                        <Paperclip className="h-4 w-4" />
                      </Button>
                      {modelId && (
                        <ModelSelectorCompact
                          value={modelId}
                          modelOptions={modelOptions}
                          disabled={isArchived || modelOptionsLoading}
                          appliesToNextPrompt={isBusy}
                          onCloseAutoFocus={() => {
                            window.requestAnimationFrame(() => {
                              const textarea = inputRef.current;
                              if (!textarea) {
                                return;
                              }
                              textarea.focus();
                              const nextCursorPosition = Math.min(
                                cursorPosition,
                                textarea.value.length,
                              );
                              textarea.setSelectionRange(
                                nextCursorPosition,
                                nextCursorPosition,
                              );
                            });
                          }}
                          onChange={onModelChange}
                          isFreeTierLocked={isFreeTierLocked}
                          freePlanModelId={freePlanModelId}
                          freeTierUnlockedModelIds={freeTierAllowedModelIds}
                          onUpgradeRequired={onUpgradeRequired}
                          reasoningEffort={sanitizedReasoningEffort}
                          defaultReasoningEffort={defaultReasoningEffort}
                          onReasoningEffortChange={onReasoningEffortChange}
                          contextInfo={contextInfo}
                          allowSnapPilotPreview={allowSnapPilotPreview}
                        />
                      )}
                      {contextUsageSlot}
                    </div>

                    <div className="composer-action-controls">
                      <PermissionModeSelector
                        value={permissionMode}
                        onChange={onPermissionModeChange}
                        planMode={planMode}
                        onPlanModeChange={setPlanMode}
                        disabled={
                          isArchived ||
                          isTogglingPermissionMode ||
                          Boolean(composerGate)
                        }
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={handleMicClick}
                        disabled={isArchived || Boolean(composerGate)}
                        data-composer-icon=""
                        aria-label="Start voice input"
                        className="h-8 w-8 rounded-full text-muted-foreground transition-colors hover:text-foreground"
                      >
                        <Mic className="size-4" strokeWidth={1.6} />
                      </Button>

                      {showInlineQuestion && !composerGate?.transient ? (
                        <Button
                          type="button"
                          size="sm"
                          onClick={(e) => {
                            e.preventDefault();
                            inlineQuestion.handleNext();
                          }}
                          disabled={
                            !inlineQuestion.hasCurrentAnswer ||
                            Boolean(composerGate)
                          }
                          className="h-8 rounded-full bg-primary px-3 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-30"
                        >
                          <Check className="h-3 w-3" />
                          <span className="sm:hidden">
                            {inlineQuestion.compactButtonLabel}
                          </span>
                          <span className="hidden sm:inline">
                            {inlineQuestion.buttonLabel}
                          </span>
                        </Button>
                      ) : isBusy &&
                        (!hasComposerContent || composerGate?.transient) ? (
                        <Button
                          type="button"
                          size="icon"
                          onClick={() => {
                            if (browserOnlineHint()) onStopStream();
                          }}
                          disabled={!isOnline}
                          title={!isOnline ? "Reconnect to stop" : undefined}
                          data-composer-icon=""
                          aria-label="Stop response"
                          className="h-8 w-8 rounded-full bg-destructive text-destructive-foreground hover:bg-destructive/90"
                          style={{ touchAction: "manipulation" }}
                        >
                          <Square className="h-3 w-3 fill-current" />
                        </Button>
                      ) : (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="relative inline-flex">
                              <Button
                                type="submit"
                                data-composer-icon=""
                                aria-label={
                                  isShellMode
                                    ? "Run command"
                                    : isBusy
                                      ? "Queue message"
                                      : "Send message"
                                }
                                aria-busy={isCreatingChat || undefined}
                                size="icon"
                                onTouchEnd={() => {
                                  inputRef.current?.blur();
                                }}
                                disabled={
                                  !isOnline ||
                                  savingSubmission ||
                                  isCreatingChat ||
                                  isArchived ||
                                  Boolean(composerGate) ||
                                  (isShellMode
                                    ? !canRunShell
                                    : !isBusy && !hasComposerContent)
                                }
                                className="h-8 w-8 rounded-full bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-30"
                              >
                                {isCreatingChat ? (
                                  <LoaderCircle
                                    aria-hidden="true"
                                    className="h-4 w-4 motion-safe:animate-spin"
                                  />
                                ) : isShellMode ? (
                                  <Terminal className="h-4 w-4" />
                                ) : (
                                  <ArrowUp className="h-4 w-4" />
                                )}
                              </Button>
                              {isOnline && isBusy && !isShellMode && (
                                <span
                                  className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-semibold leading-none text-white ring-2 ring-background"
                                  aria-hidden="true"
                                >
                                  {queuedCount + 1}
                                </span>
                              )}
                            </span>
                          </TooltipTrigger>
                          <TooltipContent side="top">
                            {!isOnline
                              ? "Reconnect to send"
                              : isCreatingChat || savingSubmission
                                ? "Saving message…"
                                : isShellMode
                                  ? "Run in terminal"
                                  : isBusy
                                    ? `Queue message (position ${queuedCount + 1})`
                                    : "Send message"}
                          </TooltipContent>
                        </Tooltip>
                      )}
                      {isBusy &&
                        !composerGate?.transient &&
                        !isShellMode &&
                        input.trim().length > 0 && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="relative inline-flex">
                                <Button
                                  type="button"
                                  size="icon"
                                  variant="secondary"
                                  disabled={
                                    !isOnline ||
                                    isArchived ||
                                    Boolean(composerGate) ||
                                    isSendingInbox ||
                                    savingSubmission ||
                                    images.length > 0 ||
                                    textAttachments.length > 0 ||
                                    selectedSkills.length > 0
                                  }
                                  onClick={async () => {
                                    if (!browserOnlineHint()) return;
                                    const text = input.trim();
                                    if (!text) return;
                                    const accepted =
                                      await onSendInboxMessage(text);
                                    if (accepted) {
                                      setInput((current) =>
                                        current.trim() === text ? "" : current,
                                      );
                                      inputRef.current?.blur();
                                    }
                                  }}
                                  className="h-8 w-8 rounded-full border border-primary/30 bg-primary/10 text-primary hover:bg-primary/20"
                                  data-composer-icon=""
                                  aria-label="Send to agent inbox"
                                >
                                  <Inbox className="h-4 w-4" />
                                </Button>
                                {inboxUnreadCount > 0 && (
                                  <span
                                    className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold leading-none text-primary-foreground ring-2 ring-background"
                                    aria-hidden="true"
                                  >
                                    {inboxUnreadCount}
                                  </span>
                                )}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="top">
                              {isOnline
                                ? "Send to agent inbox (agent reads on next step)"
                                : "Reconnect to send"}
                            </TooltipContent>
                          </Tooltip>
                        )}
                    </div>
                  </div>
                )}
              </form>
            )}
          </div>

          {recordingError && (
            <p className="mt-2 text-sm text-destructive">{recordingError}</p>
          )}
        </div>
      </>
    );
  }),
);
