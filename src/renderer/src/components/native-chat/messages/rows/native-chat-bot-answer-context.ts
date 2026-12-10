import { createContext, useContext } from 'react'
import { useBotForChat, useBotForWorkspace } from '../../../bots/bot-workspace'
import { useNativeChatVisualOwner } from '../../media/visuals/native-chat-visual-owner'

/** Agent rows here are a bot's answers where no bot owns the workspace: a group room's member
 *  turns, whose workspace is the room's home. */
export const NativeChatBotAnswerContext = createContext(false)

/** The bot speaking in a group room turn, when no single bot owns the room's workspace. */
export const NativeChatBotNameContext = createContext<string | null>(null)

/** Whether agent rows here are a bot's answers: a bot owns the workspace, or a group room says so. */
export function useNativeChatBotAnswers(): boolean {
  const inBotChat = useNativeChatInBotChat()
  return useContext(NativeChatBotAnswerContext) || inBotChat
}

/** Whether this is one of a bot's own chats (its Home Chat or another in its workspace), not a room. */
export function useNativeChatInBotChat(): boolean {
  return useBotForWorkspace(useNativeChatVisualOwner()?.worktreeId ?? null) !== null
}

/** The active bot's display name for voice lookup (group room turn bot, else the chat's bot). */
export function useNativeChatBotName(): string | null {
  const roomBotName = useContext(NativeChatBotNameContext)
  const chatBot = useBotForChat(useNativeChatVisualOwner())
  return roomBotName ?? chatBot?.name ?? null
}
