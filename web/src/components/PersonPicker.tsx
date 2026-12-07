// Rendered only when `session.org.can_view_people` is true (PRV-008, D63): never for members, nor for managers while
// per_person_views is off. The people search itself is built with the dashboards (T37) and the admin pages (T40);
// until then the control is shown disabled (docs/questions/T13-q2.md).
export function PersonPicker() {
  return (
    <div data-testid="person-picker">
      <input type="search" disabled aria-label="Person" placeholder="Person views: coming with T37" />
    </div>
  );
}
