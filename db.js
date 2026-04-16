const { Pool } = require("pg");

const pool = new Pool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  port: Number(process.env.DB_PORT || 5432)
});

async function insertAppointment(appointment) {
  const query = `
    INSERT INTO appointments (
      patient_name,
      doctor_name,
      appointment_date,
      appointment_time
    )
    VALUES ($1, $2, $3, $4)
    RETURNING id
  `;

  const values = [
    appointment.patientName,
    appointment.doctorName,
    appointment.appointmentDate,
    appointment.appointmentTime
  ];

  const result = await pool.query(query, values);
  return result.rows[0];
}

module.exports = {
  insertAppointment,
  pool
};
