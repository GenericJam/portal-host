# The phone's side of the opencode interop check, run in a portal checkout:
#
#     MIX_ENV=test mix run --no-start <portal-host>/test/interop/opencode-phone.exs <dir> <saved session id>
#
# <dir> holds the pairing code the host printed (code.txt) and opencode's server
# (opencode.txt: its URL and password, to answer as the computer would). Portal's own
# clients do what a phone does: Portal.Collab.MacDirectory lists the computer and
# resumes the saved opencode session, then Portal.Collab.Session joins it as it joins
# an omp session: the snapshot renders, a slash command runs as one (an unknown /word is
# a prompt), a reply streams back, a prompt sent while a run
# streams is steered in, a run is aborted, a permission and a question are answered
# from the phone, and a question answered on the computer goes away on the phone.
# Last, a new opencode session started from the phone shows up under the phone's id.
# Exits 1 at the first failure.

{:ok, _} = Application.ensure_all_started([:crypto, :ssl, :websockex, :inets])

alias Portal.Collab.Directory
alias Portal.Collab.Link
alias Portal.Collab.MacDirectory
alias Portal.Collab.Session

[dir, saved_sid] = System.argv()

# Portal keeps what a phone saves (session links among it) in its secure store, which
# for host runs is the portal checkout's tmp/secure_store: this check's goes in <dir>,
# removed with it, so the portal checkout and its own tests never see it.
Application.put_env(:mob_secure_store, :dir, Path.join(dir, "secure_store"))

defmodule OcInterop do
  def fail!(text) do
    IO.puts(:stderr, "FAIL: " <> text)
    System.halt(1)
  end

  def ok(text), do: IO.puts("ok: " <> text)

  def listing(room, check, what, ms \\ 30_000) do
    deadline = System.monotonic_time(:millisecond) + ms
    wait(room, check, what, deadline)
  end

  defp wait(room, check, what, deadline) do
    left = deadline - System.monotonic_time(:millisecond)

    receive do
      {:mac_directory, ^room, {:ok, listing}} ->
        if check.(listing), do: listing, else: wait(room, check, what, deadline)

      {:mac_directory, ^room, _other} ->
        wait(room, check, what, deadline)
    after
      max(left, 0) -> fail!("no listing with #{what}")
    end
  end

  # Polls the session until `check` holds on its snapshot and info.
  def until(session, check, what, ms \\ 30_000) do
    deadline = System.monotonic_time(:millisecond) + ms
    poll(session, check, what, deadline)
  end

  defp poll(session, check, what, deadline) do
    snap = Session.snapshot(session)
    info = Session.info(session)

    cond do
      check.(snap, info) ->
        {snap, info}

      System.monotonic_time(:millisecond) > deadline ->
        fail!("#{what}; the phone has: #{inspect(info, limit: 20)} #{shown(snap) |> String.slice(-600, 600)}")

      true ->
        Process.sleep(50)
        poll(session, check, what, deadline)
    end
  end

  def shown(snap), do: JSON.encode!(snap.entries)

  def question(session, match, what) do
    {_, info} = until(session, fn _, info -> Enum.any?(info.questions, &(&1["title"] =~ match)) end, what)
    Enum.find(info.questions, &(&1["title"] =~ match))
  end

  # opencode's API, as the computer's own client (the terminal) uses it.
  def api(dir, method, path, body \\ nil) do
    [url, password] = dir |> Path.join("opencode.txt") |> File.read!() |> String.split("\n", trim: true)
    auth = ~c"Basic " ++ String.to_charlist(Base.encode64("opencode:" <> password))
    headers = [{~c"authorization", auth}]
    url = String.to_charlist(url <> path)

    request =
      if body,
        do: {url, headers, ~c"application/json", JSON.encode!(body)},
        else: {url, headers}

    {:ok, {{_, status, _}, _, resp}} = :httpc.request(method, request, [], body_format: :binary)
    if status >= 300, do: fail!("opencode #{method} #{path}: #{status} #{resp}")
    if resp == "", do: nil, else: JSON.decode!(resp)
  end
end

code = dir |> Path.join("code.txt") |> File.read!() |> String.trim()
{:ok, pairing} = Directory.from_text(code)
room = pairing.link.room_id
{:ok, client} = MacDirectory.start_link({pairing, self(), [retry: 1_000]})

first =
  OcInterop.listing(
    room,
    fn l -> Enum.any?(l.stopped, &(&1.sid == saved_sid)) end,
    "the saved opencode session"
  )

if first.agents != ["opencode"], do: OcInterop.fail!("agents #{inspect(first.agents)}")
saved = Enum.find(first.stopped, &(&1.sid == saved_sid))
if saved.agent != "opencode", do: OcInterop.fail!("saved agent #{inspect(saved.agent)}")
[folder | _] = first.folders
OcInterop.ok("the listing offers the saved opencode session (#{saved.sid}; agents: opencode)")

MacDirectory.resume(client, saved.sid)

shared =
  OcInterop.listing(
    room,
    fn l -> Enum.any?(l.sessions, &(&1.sid == saved.sid)) end,
    "the resumed opencode session shared",
    60_000
  )

session_entry = Enum.find(shared.sessions, &(&1.sid == saved.sid))
if session_entry.agent != "opencode", do: OcInterop.fail!("agent #{inspect(session_entry.agent)}")
if not Link.writable?(session_entry.link), do: OcInterop.fail!("the opencode session's link can't prompt")
OcInterop.ok("the host opened a room for the session; it is listed with a control link")

{:ok, session} = Session.start_link(link: session_entry.link, name: "Interop phone")
:ok = Session.subscribe(session)

OcInterop.until(
  session,
  fn snap, info ->
    info.phase == :live and OcInterop.shown(snap) =~ "Saved opencode question" and
      OcInterop.shown(snap) =~ "Echo: Saved opencode question"
  end,
  "the snapshot with the saved conversation"
)

OcInterop.ok("snapshot renders the saved conversation")

:ok = Session.prompt(session, "hello from the phone")

OcInterop.until(
  session,
  fn snap, _ -> OcInterop.shown(snap) =~ "Echo: hello from the phone" and snap.status == :idle end,
  "the prompt answered"
)

OcInterop.ok("a prompt round-trips: the reply comes back and the run ends")

:ok = Session.prompt(session, "/portal-test-cmd hi")

OcInterop.until(
  session,
  fn snap, _ ->
    shown = OcInterop.shown(snap)
    shown =~ "Echo: Command said hi" and not (shown =~ "Echo: /portal-test-cmd") and snap.status == :idle
  end,
  "the slash command run"
)

:ok = Session.prompt(session, "/nope there")

OcInterop.until(
  session,
  fn snap, _ -> OcInterop.shown(snap) =~ "Echo: /nope there" and snap.status == :idle end,
  "the unknown /word answered as a prompt"
)

OcInterop.ok("a slash command runs as one in opencode; an unknown /word goes to the model")

:ok = Session.prompt(session, "slow")

OcInterop.until(
  session,
  fn snap, _ -> snap.status == :running and (snap.streaming || "") =~ "slow slow" end,
  "the slow reply streaming"
)

OcInterop.ok("a reply streams while it is written")

:ok = Session.prompt(session, "steer me")

OcInterop.until(
  session,
  fn snap, _ ->
    shown = OcInterop.shown(snap)
    shown =~ "slow done" and shown =~ "Echo: steer me" and snap.status == :idle
  end,
  "the steered prompt answered after the slow reply",
  30_000
)

OcInterop.ok("a prompt sent while a run streams is steered in")

:ok = Session.prompt(session, "long")

OcInterop.until(
  session,
  fn snap, _ -> snap.status == :running and snap.streaming not in [nil, ""] end,
  "the long reply streaming"
)

:ok = Session.stop(session)

OcInterop.until(
  session,
  fn snap, _ -> snap.status == :idle and OcInterop.shown(snap) =~ "aborted" end,
  "the run aborted",
  15_000
)

OcInterop.ok("abort stops the run")

:ok = Session.prompt(session, "perm")
permission = OcInterop.question(session, "shell: echo portal-perm", "the permission request")
values = Enum.map(permission["options"], & &1["value"])

if Enum.take(values, 1) != ["Allow once"] or length(values) != 3,
  do: OcInterop.fail!("permission options #{inspect(values)}")

input =
  OcInterop.listing(
    room,
    fn l -> Enum.any?(l.notices, &(&1.kind == :input and &1.sid == saved.sid)) end,
    "an input notice for the permission request"
  )

_ = input
OcInterop.ok("the permission request reaches the phone, and an input notice the listing")

:ok = Session.answer(session, permission["reqId"], "Allow once")

OcInterop.until(
  session,
  fn snap, info -> OcInterop.shown(snap) =~ "Tool answered: portal-perm" and info.questions == [] end,
  "the permission answered from the phone"
)

OcInterop.listing(
  room,
  fn l -> Enum.any?(l.notices, &(&1.kind == :done and &1.sid == saved.sid)) end,
  "a done notice for the session"
)

OcInterop.ok("a permission answered once from the phone: the command runs; a done notice follows")

:ok = Session.prompt(session, "ask me")
question = OcInterop.question(session, "Pick a color", "the question")
values = Enum.map(question["options"], & &1["value"])
if values != ["Red", "Blue", "Type an answer…"], do: OcInterop.fail!("question options #{inspect(values)}")
:ok = Session.answer(session, question["reqId"], "Blue")

OcInterop.until(
  session,
  fn snap, info ->
    OcInterop.shown(snap) =~ ~s(Tool answered: User has answered your questions: \\"Pick a color\\"=\\"Blue\\") and
      info.questions == []
  end,
  "the question answered from the phone"
)

OcInterop.ok("a question the session asks is answered from the phone")

:ok = Session.prompt(session, "ask me")
question = OcInterop.question(session, "Pick a color", "the question again")
%{"data" => [form]} = OcInterop.api(dir, :get, "/api/session/#{saved.sid}/form")
OcInterop.api(dir, :post, "/api/session/#{saved.sid}/form/#{form["id"]}/reply", %{answer: %{q0: "Red"}})

OcInterop.until(
  session,
  fn snap, info ->
    not Enum.any?(info.questions, &(&1["reqId"] == question["reqId"])) and
      OcInterop.shown(snap) =~ ~s(\\"Pick a color\\"=\\"Red\\")
  end,
  "the question withdrawn once answered on the computer"
)

OcInterop.ok("a question answered on the computer goes away on the phone (ui-request-end)")

sid = "0b6f5d1e-1111-4222-8333-#{:rand.uniform(899_999_999_999) + 100_000_000_000}"
MacDirectory.new_session(client, sid, folder.path, "hello new", "opencode")

listed =
  OcInterop.listing(
    room,
    fn l -> Enum.any?(l.sessions, &(&1.sid == sid and &1.agent == "opencode")) end,
    "the new opencode session shared",
    60_000
  )

new_entry = Enum.find(listed.sessions, &(&1.sid == sid))
{:ok, second} = Session.start_link(link: new_entry.link, name: "Interop phone")

OcInterop.until(
  second,
  fn snap, _ -> OcInterop.shown(snap) =~ "Echo: hello new" end,
  "the new session's first reply"
)

OcInterop.ok("a new opencode session started from the phone is listed under the phone's id and answers")

Session.leave(second)
Session.leave(session)
MacDirectory.stop(client)
IO.puts("OPENCODE INTEROP OK")
