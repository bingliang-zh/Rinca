import ReactMarkdown, { type Components } from 'react-markdown';
import { memo, isValidElement, type ReactNode } from 'react';
import CodeHighlight from './CodeHighlight';
import MermaidBlock from './MermaidBlock';
import rehypeSanitize from 'rehype-sanitize';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { ChatAttachment } from './chatSession';

const codeFrom = (children: ReactNode): { code: string; language?: string } => {
  if (!isValidElement(children)) return { code: String(children ?? '') };
  const props = children.props as { className?: string; children?: ReactNode };
  const language = /language-([\w-]+)/.exec(props.className ?? '')?.[1];
  return { code: typeof props.children === 'string' ? props.children : String(props.children ?? ''), language };
};

const markdownComponents: Components = {
  pre: ({ children }) => {
    const { code, language } = codeFrom(children);
    if (language === 'mermaid') return <MermaidBlock code={code} />;
    return <pre><CodeHighlight code={code} language={language} /></pre>;
  },
  code: ({ children }) => <code>{children}</code>,
  a: ({ node: _node, title, ...props }) => <a {...props} data-tooltip={title} />,
  img: ({ node: _node, title, ...props }) => <img {...props} data-tooltip={title} />,
};

/* Memoized: react-markdown re-parses its source synchronously on every
   render, so message bodies stay untouched until their own text changes. */
export const ChatMessageContent = memo(function ChatMessageContent({
  content,
  attachments,
  markdown,
  pending,
}: {
  content: string;
  attachments?: ChatAttachment[];
  markdown: boolean;
  pending?: boolean;
}) {
  return (
    <>
      {markdown ? (
        <div className="chat-markdown">
          {/* A chat message's real newlines are line breaks the author typed
              (pasted multi-line text included). CommonMark reads a single
              newline as a soft break rendered as a space, and the markdown
              bubble is white-space:normal, so without remark-breaks a
              multi-line send arrives visually joined into one line —
              everything past the first Enter disappears from the layout. */}
          <ReactMarkdown skipHtml={true} remarkPlugins={[remarkGfm, remarkBreaks]} rehypePlugins={[rehypeSanitize]} components={markdownComponents}>
            {content}
          </ReactMarkdown>
        </div>
      ) : content}
      {attachments?.map((attachment) => (
        <img key={attachment.id} className="chat-message-image" src={attachment.dataUrl} alt={attachment.name} />
      ))}
      {!content && !attachments?.length && pending ? <span className="spinner" /> : ''}
    </>
  );
});
