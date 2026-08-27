import llm
import re
import traceback

def dump(args):
   print("OpenWhisk context variables:")
   for key in args.keys():
      if key.startswith("__"):
          print(f"{key}: {args[key]}")

def chat(args):
  # Exactly ONE model request per invocation (see llm.LLM.ask -> a single
  # chat.completions.create). No while/loop, no recursion, no agentic
  # continuation, no retry on the model's semantic output. Welcome (input="")
  # and RAG (input="@") are static and never call the model. An empty model
  # answer is returned as-is (React shows a controlled empty-response message);
  # it never triggers a second AI request.
  inp = args.get("input", "")
  # Diagnostic only: how many selected emails reached the action. Appears in
  # the activation result (not the streamed output), invisible to the UI.
  emails_in = args.get("emails", [])
  emails_n = len(emails_in) if isinstance(emails_in, list) else 0

  try:
    ai = llm.LLM(args)

    if inp == "":
      out = ai.welcome(args)
    elif inp == "@":
      out = ai.rag(args)
    else:
      out = ai.ask(args, inp)

  except Exception as e:
    traceback.print_exc()
    out = f"Error: {str(e)}\n"

  return { "output": out, "streaming": True, "emails_n": emails_n }

