import { act, renderHook } from "@testing-library/react";
import {
  type Mock,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  type UseStreamingContentOptions,
  useStreamingContent,
} from "../useStreamingContent";

// Mock getStreamingEnabled to control streaming behavior in tests
vi.mock("../useStreamingEnabled", () => ({
  getStreamingEnabled: vi.fn(() => true),
}));

import { getStreamingEnabled } from "../useStreamingEnabled";

describe("useStreamingContent", () => {
  let onUpdateMessage: Mock;
  let streamingMarkdownCallbacks: {
    setCurrentMessageId: Mock;
    onStreamEnd: Mock;
  };

  const defaultOptions = (): UseStreamingContentOptions => ({
    onUpdateMessage,
    streamingMarkdownCallbacks,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    onUpdateMessage = vi.fn();
    streamingMarkdownCallbacks = {
      setCurrentMessageId: vi.fn(),
      onStreamEnd: vi.fn(),
    };
    (getStreamingEnabled as Mock).mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  describe("handleStreamEvent", () => {
    it("returns false for non-stream_event messages", () => {
      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      const handled = result.current.handleStreamEvent({
        type: "message",
        content: "hello",
      });

      expect(handled).toBe(false);
    });

    it("consumes stream_event messages without updates when streaming is disabled", () => {
      (getStreamingEnabled as Mock).mockReturnValue(false);

      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      const handled = result.current.handleStreamEvent({
        type: "stream_event",
        event: { type: "message_start" },
      });

      expect(handled).toBe(true);
      expect(onUpdateMessage).not.toHaveBeenCalled();
      expect(
        streamingMarkdownCallbacks.setCurrentMessageId,
      ).not.toHaveBeenCalled();
    });

    it("returns true for stream_event with no event data", () => {
      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      const handled = result.current.handleStreamEvent({
        type: "stream_event",
      });

      expect(handled).toBe(true);
    });

    it("handles message_start and sets current message ID", () => {
      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "msg-123" },
          },
        });
      });

      expect(
        streamingMarkdownCallbacks.setCurrentMessageId,
      ).toHaveBeenCalledWith("msg-123");
    });

    it("handles content_block_start and creates streaming message", () => {
      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      // First send message_start to set the ID
      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "msg-123" },
          },
        });
      });

      // Then send content_block_start
      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        });
      });

      expect(onUpdateMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "msg-123",
          type: "assistant",
          _isStreaming: true,
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({ type: "text" }),
            ]),
          }),
        }),
      );
    });

    it("accumulates text deltas and throttles updates", () => {
      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      // Set up streaming
      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "msg-123" },
          },
        });
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        });
      });

      // Clear previous calls
      onUpdateMessage.mockClear();

      // Send multiple deltas rapidly
      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Hello" },
          },
        });
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: " world" },
          },
        });
      });

      // Before throttle fires, no update
      expect(onUpdateMessage).not.toHaveBeenCalled();

      // Advance past the base throttle interval.
      act(() => {
        vi.advanceTimersByTime(100);
      });

      // Now update should have fired with accumulated text
      expect(onUpdateMessage).toHaveBeenCalledTimes(1);
      expect(onUpdateMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({ text: "Hello world" }),
            ]),
          }),
        }),
      );
    });

    it("forces continuous deltas out by the oldest unpublished deadline", () => {
      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "msg-123" },
          },
        });
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        });
      });
      onUpdateMessage.mockClear();

      for (const text of ["a", "b", "c", "d"]) {
        act(() => {
          result.current.handleStreamEvent({
            type: "stream_event",
            event: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text },
            },
          });
          vi.advanceTimersByTime(50);
        });
      }

      expect(onUpdateMessage).toHaveBeenCalledTimes(1);
      expect(onUpdateMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({ text: "abcd" }),
            ]),
          }),
        }),
      );
    });

    it("re-arms when a flush callback accepts another delta", () => {
      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "msg-123" },
          },
        });
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        });
      });
      onUpdateMessage.mockClear();
      onUpdateMessage.mockImplementationOnce(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "b" },
          },
        });
      });

      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "a" },
          },
        });
        vi.advanceTimersByTime(100);
      });
      expect(onUpdateMessage).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(onUpdateMessage).toHaveBeenCalledTimes(2);
      expect(onUpdateMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({ text: "ab" }),
            ]),
          }),
        }),
      );
    });

    it("preserves live tool identity and publishes complete input JSON", () => {
      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "msg-tool" },
          },
        });
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "tool-123",
              name: "Bash",
              input: {},
            },
          },
        });
      });

      expect(onUpdateMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                type: "tool_use",
                id: "tool-123",
                name: "Bash",
                input: {},
              }),
            ]),
          }),
        }),
      );
      onUpdateMessage.mockClear();

      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json: '{"command":',
            },
          },
        });
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '"pwd"}' },
          },
        });
        vi.advanceTimersByTime(100);
      });

      expect(onUpdateMessage).toHaveBeenCalledTimes(1);
      expect(onUpdateMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({ input: { command: "pwd" } }),
            ]),
          }),
        }),
      );
    });

    it("handles thinking deltas", () => {
      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "msg-123" },
          },
        });
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" },
          },
        });
      });

      onUpdateMessage.mockClear();

      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Let me think..." },
          },
        });
      });

      act(() => {
        vi.advanceTimersByTime(100);
      });

      expect(onUpdateMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({ thinking: "Let me think..." }),
            ]),
          }),
        }),
      );
    });

    it("handles message_stop and calls onStreamEnd", () => {
      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "msg-123" },
          },
        });
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "message_stop",
          },
        });
      });

      expect(streamingMarkdownCallbacks.onStreamEnd).toHaveBeenCalled();
    });

    it("flushes pending throttled text when the stream stops", () => {
      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "msg-123" },
          },
        });
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        });
      });

      onUpdateMessage.mockClear();

      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "final chunk" },
          },
        });
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "message_stop",
          },
        });
      });

      expect(onUpdateMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({ text: "final chunk" }),
            ]),
          }),
        }),
      );
      expect(streamingMarkdownCallbacks.onStreamEnd).toHaveBeenCalled();
    });
  });

  describe("cleanup", () => {
    it("clears pending throttle timers", () => {
      const { result } = renderHook(() =>
        useStreamingContent(defaultOptions()),
      );

      // Set up streaming and send delta to start throttle timer
      act(() => {
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "msg-123" },
          },
        });
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        });
        result.current.handleStreamEvent({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Hello" },
          },
        });
      });

      onUpdateMessage.mockClear();

      // Call cleanup
      act(() => {
        result.current.cleanup();
      });

      // Advance timers - should not trigger update since timer was cleared
      act(() => {
        vi.advanceTimersByTime(100);
      });

      expect(onUpdateMessage).not.toHaveBeenCalled();
    });
  });
});
