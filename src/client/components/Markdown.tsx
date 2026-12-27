import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

export function Markdown({ children }: { children: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
          // Replies can quote text from a checked site. Loading an image from it
          // would send a request to that site's server, so show the alt text only.
          img: ({ alt }) => <span>{alt ? `[image: ${alt}]` : "[image]"}</span>
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
