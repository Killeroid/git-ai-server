export function PageStub({ title, owner }: { title: string; owner: string }) {
  return (
    <section>
      <h1>{title}</h1>
      <p>This page is built in task {owner}.</p>
    </section>
  );
}
